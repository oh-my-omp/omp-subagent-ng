import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { cfgCompactionThresholdTokens } from "@oh-my-pi/pi-coding-agent/session/context-settings";
import { loadSessionFile } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { replicaFilePath } from "../extensions/_shared/fork-replica.ts";
import { readReplicaFile } from "../extensions/fork-task/replica-file.ts";
import { assistantToolCall } from "./extension-harness.ts";
import {
	type ForkHost,
	forkHost,
	type HostedSession,
	lastMessageIsToolResult,
	lastMessageMentions,
	type Reply,
	toolOutcome,
	type WireRequest,
} from "./fork-task-host.ts";
import { siblingViolations, type TranscriptText } from "./fork-task-oracle.ts";

const UUIDV7_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const MOVED_PAST_PARK = "has moved past the request it kept at park";

type ForkCall = { readonly cue: string; readonly id: string; readonly input: unknown };

function scriptFor(calls: readonly ForkCall[]): (request: WireRequest) => Reply {
	return (request) => {
		const call = calls.find((candidate) => lastMessageMentions(request, candidate.cue));
		if (call) return { kind: "call", id: call.id, name: "fork_task", input: call.input };
		return { kind: "text", text: lastMessageIsToolResult(request) ? "parent done" : "ack" };
	};
}

const hosts: ForkHost[] = [];

afterEach(async () => {
	for (const host of hosts.splice(0)) await host.close();
});

async function started(calls: readonly ForkCall[]): Promise<{ readonly host: ForkHost; readonly parent: HostedSession }> {
	const host = await forkHost(scriptFor(calls));
	hosts.push(host);
	return { host, parent: await host.parent() };
}

function childFile(host: ForkHost, name: string): string {
	return path.join(host.artifactsDir(), `${name}.jsonl`);
}

async function transcripts(host: ForkHost, names: readonly string[]): Promise<TranscriptText[]> {
	return Promise.all(names.map(async (name) => ({ name: `${name}.jsonl`, text: await fs.readFile(childFile(host, name), "utf8") })));
}

async function exists(file: string): Promise<boolean> {
	return fs.access(file).then(
		() => true,
		() => false,
	);
}

function stagingRoot(host: ForkHost): string {
	return path.join(host.artifactsDir(), ".fork-task-staging");
}

async function parkedSource(host: ForkHost, id: string, marker: string): Promise<string> {
	const peer = await host.host(
		{ kind: "sub", id, name: id, depth: 1 },
		SessionManager.create(host.cwd, path.join(host.dir, `${id}-sessions`)),
	);
	await peer.session.prompt(`${marker} turn`);
	await host.park(peer, id);
	const reopened = await SessionManager.open(peer.file, path.dirname(peer.file));
	reopened.appendMessage(assistantToolCall("late", "read", {}, Date.now() + 60_000));
	await reopened.flush();
	await reopened.close();
	return peer.file;
}

describe("fork_task batch same-source CoW baseline reuse", () => {
	test("siblings of one source share a frozen prefix across shared and isolated workspaces and resume in place", async () => {
		const names = ["SharedChild", "IsoChildA", "IsoChildB"] as const;
		const { host, parent } = await started([
			{
				cue: "FORK-MIXED",
				id: "call_mixed",
				input: {
					context: "batch test",
					tasks: [
						{ name: "SharedChild", task: "inspect a", workspace: "shared" },
						{ name: "IsoChildA", task: "edit b", workspace: "isolated_from_caller" },
						{ name: "IsoChildB", task: "edit c", workspace: "isolated_from_caller" },
					],
				},
			},
		]);
		const extraDir = path.join(host.dir, "extra-cwd");
		await fs.mkdir(extraDir);
		await parent.sessionManager.addWorkspaceDirectory(extraDir);
		await parent.session.prompt("SOURCE_CALLER first turn");
		await parent.session.prompt("FORK-MIXED");

		expect(toolOutcome(parent.session.agent.state.messages, "call_mixed")).toEqual({ isError: false, text: "dispatched" });
		expect(await exists(stagingRoot(host))).toBe(false);
		expect(siblingViolations(await transcripts(host, names))).toEqual([]);

		const ids = new Set<string>();
		for (const name of names) {
			const file = childFile(host, name);
			const loaded = await loadSessionFile(file);
			expect(loaded.malformedRecords).toBe(0);
			expect(loaded.invalidHeader).toBe(false);
			const header = loaded.entries[0];
			if (header?.type !== "session") throw new Error(`${name} has no session header`);
			expect(header.id).toMatch(UUIDV7_RE);
			ids.add(header.id);
			if (name === "SharedChild") {
				expect(header.cwd).toBe(host.cwd);
				expect(header.additionalDirectories).toEqual([path.resolve(extraDir)]);
			} else {
				expect(header.cwd).toBe("");
				expect(header.additionalDirectories).toBeUndefined();
			}
			const replica = await readReplicaFile(replicaFilePath(file));
			if (replica?.replay.kind !== "prefix") throw new Error(`${name} does not replay the parent's prefix`);
			const notice = loaded.entries.at(-1);
			if (notice?.type !== "message" || notice.message.role !== "developer") throw new Error(`${name} does not end with the fork notice`);
			expect(notice.id).toBe(replica.replay.notice.entryId);
			expect(notice.message.timestamp).toBe(replica.replay.notice.timestamp);
			const content = typeof notice.message.content === "string" ? notice.message.content : "";
			expect(content).toContain(name === "SharedChild" ? "share the parent's working directory" : "isolated copy of the workspace");

			const inode = (await fs.stat(file)).ino;
			const resumed = await SessionManager.open(file, path.dirname(file));
			resumed.appendMessage({ role: "user", content: [{ type: "text", text: `turn ${name}` }], timestamp: 4000 });
			await resumed.flush();
			await resumed.close();
			expect((await fs.stat(file)).ino).toBe(inode);
		}
		expect(ids.size).toBe(names.length);
	});

	test("a refused batch writes nothing, and a batch with a stale parked source removes what it staged", async () => {
		const { host, parent } = await started([
			{
				cue: "FORK-REFUSED",
				id: "call_refused",
				input: {
					context: "refused batch",
					tasks: [
						{ name: "OkOne", task: "a", workspace: "shared" },
						{ name: "OkTwo", task: "b", workspace: "shared" },
						{ name: "BadSource", from: "Nobody", task: "c", workspace: "shared" },
					],
				},
			},
			{
				cue: "FORK-STALE",
				id: "call_stale",
				input: {
					context: "failing batch",
					tasks: [
						{ name: "CallerOne", task: "a", workspace: "shared" },
						{ name: "CallerTwo", task: "b", workspace: "shared" },
						{ name: "StaleOne", from: "ParkedStale", task: "c", workspace: "shared" },
						{ name: "StaleTwo", from: "ParkedStale", task: "d", workspace: "shared" },
					],
				},
			},
		]);
		await parent.session.prompt("SOURCE_CALLER first turn");
		await parent.session.prompt("FORK-REFUSED");
		expect(toolOutcome(parent.session.agent.state.messages, "call_refused").isError).toBe(true);
		expect(await exists(host.artifactsDir())).toBe(false);
		expect(host.spawned).toEqual([]);

		await parkedSource(host, "ParkedStale", "SOURCE_PARKED");
		await parent.session.prompt("FORK-STALE");
		const failed = toolOutcome(parent.session.agent.state.messages, "call_stale");
		expect(failed.isError).toBe(true);
		expect(failed.text).toContain(MOVED_PAST_PARK);
		expect(await exists(stagingRoot(host))).toBe(false);
		for (const name of ["CallerOne", "CallerTwo", "StaleOne", "StaleTwo"]) expect(await exists(childFile(host, name))).toBe(false);
		expect(host.spawned).toEqual([]);
	});

	test("a single task forks on its own, a stale parked single source is refused, and shake tasks elide their own transcripts", async () => {
		const { host, parent } = await started([
			{
				cue: "FORK-SOLO",
				id: "call_solo",
				input: { context: "single task", tasks: [{ name: "Solo", task: "check", workspace: "shared" }] },
			},
			{
				cue: "FORK-STALE-SOLO",
				id: "call_stale_solo",
				input: {
					context: "single stale parked",
					tasks: [{ name: "SoloStaleChild", from: "SoloStale", task: "check", workspace: "shared" }],
				},
			},
			{
				cue: "FORK-SHAKE",
				id: "call_shake",
				input: {
					context: "shake tasks do not share a baseline",
					tasks: [
						{ name: "ShakeOne", task: "a", workspace: "shared", shake: true },
						{ name: "ShakeTwo", task: "b", workspace: "shared", shake: true },
					],
				},
			},
		]);
		await parent.session.prompt("SOURCE_CALLER first turn");
		await parent.session.prompt("FORK-SOLO");
		expect(toolOutcome(parent.session.agent.state.messages, "call_solo")).toEqual({ isError: false, text: "dispatched" });
		const solo = await loadSessionFile(childFile(host, "Solo"));
		expect(solo.malformedRecords).toBe(0);
		expect(solo.invalidHeader).toBe(false);
		expect((await readReplicaFile(replicaFilePath(childFile(host, "Solo"))))?.replay.kind).toBe("prefix");

		await parkedSource(host, "SoloStale", "SOLO_PARKED");
		await parent.session.prompt("FORK-STALE-SOLO");
		const stale = toolOutcome(parent.session.agent.state.messages, "call_stale_solo");
		expect(stale.isError).toBe(true);
		expect(stale.text).toContain(MOVED_PAST_PARK);
		expect(await exists(childFile(host, "SoloStaleChild"))).toBe(false);

		await parent.session.prompt("FORK-SHAKE");
		const shaken = toolOutcome(parent.session.agent.state.messages, "call_shake");
		expect(shaken.isError).toBe(false);
		expect(shaken.text).toContain("ShakeOne: shake freed");
		expect(shaken.text).toContain("ShakeTwo: shake freed");
		for (const name of ["ShakeOne", "ShakeTwo"]) {
			expect((await readReplicaFile(replicaFilePath(childFile(host, name))))?.replay.kind).toBe("own");
		}
		expect(host.spawned).toEqual(["Solo", "ShakeOne", "ShakeTwo"]);
		expect(await exists(stagingRoot(host))).toBe(false);
	});

	test("a source at 55% or more of its auto-compact limit is shaken even when the item does not ask for it", async () => {
		const { host, parent } = await started([
			{
				cue: "FORK-LIGHT",
				id: "call_light",
				input: { context: "light source", tasks: [{ name: "Light", task: "a", workspace: "shared", shake: false }] },
			},
			{
				cue: "FORK-HEAVY",
				id: "call_heavy",
				input: {
					context: "heavy source",
					tasks: [
						{ name: "HeavyOne", task: "a", workspace: "shared", shake: false },
						{ name: "HeavyTwo", task: "b", workspace: "shared" },
					],
				},
			},
		]);
		await parent.session.prompt("SOURCE_CALLER first turn");
		const lightTokens = parent.session.getContextUsage()?.tokens ?? 0;
		expect(lightTokens).toBeGreaterThan(0);
		cfgCompactionThresholdTokens.override(parent.session.settings, lightTokens * 4);
		await parent.session.prompt("FORK-LIGHT");
		expect(toolOutcome(parent.session.agent.state.messages, "call_light")).toEqual({ isError: false, text: "dispatched" });
		expect((await readReplicaFile(replicaFilePath(childFile(host, "Light"))))?.replay.kind).toBe("prefix");

		const heavyTokens = parent.session.getContextUsage()?.tokens ?? 0;
		cfgCompactionThresholdTokens.override(parent.session.settings, Math.ceil(heavyTokens / 0.6));
		await parent.session.prompt("FORK-HEAVY");
		const heavy = toolOutcome(parent.session.agent.state.messages, "call_heavy");
		expect(heavy.isError).toBe(false);
		for (const name of ["HeavyOne", "HeavyTwo"]) {
			expect(heavy.text).toContain(`${name}: shake forced because the source holds`);
			expect((await readReplicaFile(replicaFilePath(childFile(host, name))))?.replay.kind).toBe("own");
		}
		expect(host.spawned).toEqual(["Light", "HeavyOne", "HeavyTwo"]);
	});

	test("a multi-source batch keeps one frozen prefix per source without cross-contamination", async () => {
		const { host, parent } = await started([
			{
				cue: "FORK-MULTI",
				id: "call_multi",
				input: {
					context: "multi source",
					tasks: [
						{ name: "CallerA", task: "a", workspace: "shared" },
						{ name: "PeerA", from: "PeerAgent", task: "b", workspace: "shared" },
						{ name: "CallerB", task: "c", workspace: "isolated_from_caller" },
						{ name: "PeerB", from: "PeerAgent", task: "d", workspace: "isolated_from_caller" },
					],
				},
			},
		]);
		const peer = await host.host(
			{ kind: "sub", id: "PeerAgent", name: "peer", depth: 1 },
			SessionManager.create(host.cwd, path.join(host.dir, "peer-sessions")),
		);
		await peer.session.prompt("SOURCE_PEER turn");
		await parent.session.prompt("SOURCE_CALLER first turn");
		await parent.session.prompt("FORK-MULTI");
		expect(toolOutcome(parent.session.agent.state.messages, "call_multi")).toEqual({ isError: false, text: "dispatched" });

		const callers = await transcripts(host, ["CallerA", "CallerB"]);
		const peers = await transcripts(host, ["PeerA", "PeerB"]);
		expect(siblingViolations(callers)).toEqual([]);
		expect(siblingViolations(peers)).toEqual([]);
		for (const { name, text } of callers) {
			expect([name, text.includes("SOURCE_CALLER"), text.includes("SOURCE_PEER")]).toEqual([name, true, false]);
		}
		for (const { name, text } of peers) {
			expect([name, text.includes("SOURCE_PEER"), text.includes("SOURCE_CALLER")]).toEqual([name, true, false]);
		}
		expect(await exists(stagingRoot(host))).toBe(false);
	});
});
