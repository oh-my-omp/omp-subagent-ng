import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { replicaFilePath } from "../extensions/_shared/fork-replica.ts";
import { readReplicaFile } from "../extensions/fork-task/replica-file.ts";
import { SENT_HEAD_ENTRY } from "../omomp-shared/request-head.ts";
import {
	type ForkHost,
	forkHost,
	lastMessageIsToolResult,
	lastMessageMentions,
	type Reply,
	toolOutcome,
	type WireRequest,
	wireRequestSchema,
} from "./fork-task-host.ts";
import { siblingViolations, type TranscriptText, wirePrefixViolations } from "./fork-task-oracle.ts";

const FORK_CALL = "call_fork";
const SIBLINGS = ["Alpha", "Beta", "Gamma"] as const;
const RUNNABLE = ["Alpha", "Beta"] as const;

type Backstop =
	| { readonly kind: "real-omp"; readonly suite: string; readonly test: string; readonly runs: string }
	| { readonly kind: "repository"; readonly file: string }
	| { readonly kind: "delivery"; readonly how: string };

type BlindSpot = { readonly substitutes: string; readonly unseen: string; readonly backstops: readonly Backstop[] };

const SHARED_FORK_E2E: Backstop = {
	kind: "real-omp",
	suite: "oh-my-omp/shared test/harness-exempt-e2e.test.ts",
	test: "omp-subagent-more fork-task: the fork child keeps the parent's system prompt byte for byte across its turns",
	runs: "daily in the trace-e2e job of oh-my-omp/shared upstream-watch.yml against the newest host, one child on anthropic-messages",
};

const REAL_MODEL_DELIVERY: Backstop = {
	kind: "delivery",
	how: "the real-model omp e2e run before a change that touches fork_task is delivered",
};

const EXERCISED_API = "openai-completions";

const BLIND_SPOTS = {
	provider: {
		substitutes: `the model endpoint: a scripted ${EXERCISED_API} server on 127.0.0.1 that answers by the last message`,
		unseen:
			"live provider-side prompt caching and compaction billing, rate limits, and the tool calls a real model makes (anthropic-messages and openai-responses wire codecs and compaction alignment are covered by tests/fork-task-compaction-trace.test.ts)",
		backstops: [SHARED_FORK_E2E, { kind: "repository", file: "tests/fork-task-compaction-trace.test.ts" }, REAL_MODEL_DELIVERY],
	},
	taskTool: {
		substitutes: "the host's task tool: a stand-in that emits before_subagent_spawn for each item and spawns nothing",
		unseen:
			"how the host's task executor starts a fork child: the agent definition, model and tool set it gives the child, and the hook order between before_subagent_spawn and the child's first request",
		backstops: [SHARED_FORK_E2E],
	},
	childHosting: {
		substitutes:
			"the child session: the test opens each staged transcript itself and assembles AgentSession, Agent and ExtensionRunner by hand",
		unseen:
			"changes in how the host's own session factory wires the context, payload and response hooks and opens a staged transcript; more than one sibling under the real executor has no other check",
		backstops: [SHARED_FORK_E2E, { kind: "repository", file: "tests/host-surface-probe.test.ts" }],
	},
	dispatchJudge: {
		substitutes: "the dispatch judge's model: a fixed `split: false` and `report-limit: false` reply",
		unseen: "the verdicts and latency of a real judge model",
		backstops: [
			{ kind: "repository", file: "tests/report-limit.test.ts" },
			{ kind: "repository", file: "tests/task-split-check-memory.test.ts" },
			REAL_MODEL_DELIVERY,
		],
	},
} satisfies Readonly<Record<string, BlindSpot>>;

const forkInput = {
	context: "trace batch",
	tasks: [
		{ name: "Alpha", task: "inspect a", workspace: "shared" },
		{ name: "Beta", task: "inspect b", workspace: "shared" },
		{ name: "Gamma", task: "edit c", workspace: "isolated_from_caller" },
	],
};

function script(request: WireRequest): Reply {
	if (lastMessageMentions(request, "FORK-NOW")) return { kind: "call", id: FORK_CALL, name: "fork_task", input: forkInput };
	if (lastMessageIsToolResult(request)) return { kind: "text", text: "parent done" };
	if (lastMessageMentions(request, "TURN-ONE")) return { kind: "text", text: "ack TURN-ONE" };
	return { kind: "text", text: "child done" };
}

const parentRequestShaping: ExtensionFactory = (pi) => {
	pi.on("before_agent_start", () => ({ systemPrompt: ["PARENT-SYSTEM-PROMPT"] }));
	pi.on("context", (event) => ({
		messages: event.messages.map((message, index) =>
			index === 0 && message.role === "user"
				? {
						...message,
						content: [
							{ type: "text" as const, text: "PARENT-CONTEXT" },
							...(typeof message.content === "string" ? [{ type: "text" as const, text: message.content }] : message.content),
						],
					}
				: message,
		),
	}));
};

const hosts: ForkHost[] = [];

afterEach(async () => {
	for (const host of hosts.splice(0)) await host.close();
});

function requestAt(host: ForkHost, index: number): WireRequest {
	const request = host.provider.requests[index];
	if (!request) throw new Error(`the provider received ${host.provider.requests.length} requests, not ${index + 1}`);
	return request;
}

async function forkedBatch() {
	const host = await forkHost(script);
	hosts.push(host);
	const parent = await host.parent([parentRequestShaping]);
	await parent.session.prompt("TURN-ONE");
	await parent.session.prompt("FORK-NOW");
	const forkRequest = requestAt(host, 1);
	return { host, parent, forkRequest, parentNext: requestAt(host, 2), inherited: forkRequest.messages.length + 1 };
}

async function siblingsOf(host: ForkHost): Promise<TranscriptText[]> {
	return Promise.all(
		SIBLINGS.map(async (name) => ({
			name: `${name}.jsonl`,
			text: await fs.readFile(path.join(host.artifactsDir(), `${name}.jsonl`), "utf8"),
		})),
	);
}

async function firstChildRequest(host: ForkHost, name: string, extensions: readonly ExtensionFactory[] = []): Promise<WireRequest> {
	const child = await host.child(name, extensions);
	const before = host.provider.requests.length;
	await child.session.prompt(`assignment for ${name}`);
	return requestAt(host, before);
}

function lineIndexOf(text: string, needle: string): number {
	return text.split("\n").findIndex((line) => line.includes(needle));
}

function replaceLine(text: string, index: number, edit: (line: string) => string): string {
	return text
		.split("\n")
		.map((line, at) => (at === index ? edit(line) : line))
		.join("\n");
}

describe("fork_task trace invariants", () => {
	test("each child's first request extends the parent's request through its response, and siblings share one frozen prefix", async () => {
		const { host, parent, forkRequest, parentNext, inherited } = await forkedBatch();
		expect(toolOutcome(parent.session.agent.state.messages, FORK_CALL)).toEqual({ isError: false, text: "dispatched" });
		expect(host.spawned).toEqual([...SIBLINGS]);
		expect(JSON.stringify(forkRequest.messages[0])).toContain("PARENT-SYSTEM-PROMPT");
		expect(JSON.stringify(forkRequest.messages[1])).toContain("PARENT-CONTEXT");
		const siblings = await siblingsOf(host);
		expect(siblings.filter((sibling) => sibling.text.includes("PARENT-CONTEXT"))).toEqual([]);
		expect(siblingViolations(siblings)).toEqual([]);
		for (const name of RUNNABLE) {
			const request = await firstChildRequest(host, name);
			expect(wirePrefixViolations(parentNext, inherited, request)).toEqual([]);
			expect(JSON.stringify(request.messages.slice(inherited))).toContain(`assignment for ${name}`);
		}
		expect(host.errors).toEqual([]);
		expect(host.logs.filter((record) => record.level === "warn" || record.level === "error")).toEqual([]);
	});

	test("a child reopened from its file still sends the parent's system prompt and tools and extends its own last request", async () => {
		const { host, forkRequest } = await forkedBatch();
		const child = await host.child("Alpha");
		await child.session.prompt("assignment for Alpha");
		const last = requestAt(host, host.provider.requests.length - 1);
		await host.park(child, "Alpha");
		const reopened = await host.child("Alpha");
		await reopened.session.prompt("follow up for Alpha");
		const resumed = requestAt(host, host.provider.requests.length - 1);
		expect(resumed.messages[0]).toEqual(forkRequest.messages[0]);
		expect(resumed.tools).toEqual(forkRequest.tools);
		expect(resumed.messages.slice(0, last.messages.length)).toEqual(last.messages);
		expect(JSON.stringify(resumed.messages.at(-1))).toContain("follow up for Alpha");
	});

	test("a parked source whose transcript has no record of what it was sent with is refused before anything is spawned", async () => {
		const host = await forkHost((request) => {
			if (lastMessageMentions(request, "FORK-OLD")) {
				return {
					kind: "call",
					id: FORK_CALL,
					name: "fork_task",
					input: { context: "old source", tasks: [{ name: "FromOld", task: "check", from: "Old", workspace: "shared" }] },
				};
			}
			return { kind: "text", text: "ok" };
		});
		hosts.push(host);
		const parent = await host.parent();
		await parent.session.prompt("TURN-ONE");
		const old = await host.host(
			{ kind: "sub", id: "Old", name: "task", depth: 1 },
			SessionManager.create(host.cwd, path.join(host.dir, "sessions")),
		);
		await old.session.prompt("old work");
		await host.park(old, "Old");
		const recorded = await fs.readFile(old.file, "utf8");
		expect(recorded).toContain(SENT_HEAD_ENTRY);
		await fs.writeFile(old.file, recorded.replaceAll(SENT_HEAD_ENTRY, "someone-else/sent-head"));
		await parent.session.prompt("FORK-OLD");
		const outcome = toolOutcome(parent.session.agent.state.messages, FORK_CALL);
		expect(outcome.isError).toBe(true);
		expect(outcome.text).toContain("agent `Old`'s transcript holds no record of the system prompt and tools");
		expect(host.spawned).toEqual([]);
	});

	test("a probe extension that rewrites inherited history in the child's payload is reported at the rewritten message", async () => {
		const { host, parentNext, inherited } = await forkedBatch();
		const rewritten = parentNext.messages.findIndex((message) => JSON.stringify(message).includes("ack TURN-ONE"));
		expect(rewritten).toBeGreaterThan(0);
		const rewriteHistory: ExtensionFactory = (pi) => {
			pi.on("before_provider_request", (event) => {
				const payload = wireRequestSchema.parse(event.payload);
				return {
					...payload,
					messages: payload.messages.map((message): unknown => JSON.parse(JSON.stringify(message).replace("ack TURN-ONE", "ack TURN-1"))),
				};
			});
		};
		const request = await firstChildRequest(host, "Alpha", [rewriteHistory]);
		expect(wirePrefixViolations(parentNext, inherited, request)).toEqual([
			{ at: `messages[${rewritten}]`, detail: expect.stringContaining("ack TURN-1") },
		]);
	});

	test("a probe extension that drops the parent's response from the child's context is reported where the response belongs", async () => {
		const { host, parentNext, inherited } = await forkedBatch();
		const dropResponse: ExtensionFactory = (pi) => {
			pi.on("context", (event) => ({
				messages: event.messages.filter(
					(message) =>
						message.role !== "assistant" || !message.content.some((part) => part.type === "toolCall" && part.name === "fork_task"),
				),
			}));
		};
		const request = await firstChildRequest(host, "Alpha", [dropResponse]);
		expect(wirePrefixViolations(parentNext, inherited, request)).toEqual([
			{ at: `messages[${inherited - 1}]`, detail: expect.stringContaining("fork_task") },
		]);
	});

	test("a probe extension that changes the child's model and tool declarations is reported at both", async () => {
		const { host, parentNext, inherited } = await forkedBatch();
		expect(parentNext.tools?.length ?? 0).toBeGreaterThan(0);
		const reshapeRequest: ExtensionFactory = (pi) => {
			pi.on("before_provider_request", (event) => {
				const payload = wireRequestSchema.parse(event.payload);
				return { ...payload, model: `${payload.model}-probe`, tools: payload.tools?.slice(0, -1) };
			});
		};
		const request = await firstChildRequest(host, "Alpha", [reshapeRequest]);
		expect(wirePrefixViolations(parentNext, inherited, request)).toEqual([
			{ at: "model", detail: expect.stringContaining("-probe") },
			{ at: "tools", detail: "tool declarations differ from the parent's request" },
		]);
	});

	test("tampering one sibling's transcript is reported at the tampered line", async () => {
		const { host } = await forkedBatch();
		const [alpha, beta, gamma] = await siblingsOf(host);
		if (!alpha || !beta || !gamma) throw new Error("the batch did not stage three siblings");
		const inheritedLine = lineIndexOf(beta.text, "ack TURN-ONE");
		expect(inheritedLine).toBeGreaterThan(1);
		const betaLines = beta.text.split("\n").filter((line) => line !== "");
		const alphaId = JSON.stringify(JSON.parse(alpha.text.split("\n")[1] ?? "{}").id);
		const betaId = JSON.stringify(JSON.parse(beta.text.split("\n")[1] ?? "{}").id);
		const gammaNotice = gamma.text.split("\n").filter((line) => line !== "").length - 1;

		const tampered: ReadonlyArray<readonly [TranscriptText, string]> = [
			[
				{ name: beta.name, text: replaceLine(beta.text, inheritedLine, (line) => line.replace("ack TURN-ONE", "ack TURN-1NE")) },
				`Beta.jsonl:${inheritedLine + 1}`,
			],
			[{ name: beta.name, text: replaceLine(beta.text, 1, (line) => `${line} `) }, "Beta.jsonl:2"],
			[{ name: beta.name, text: replaceLine(beta.text, 1, (line) => line.replace(betaId, alphaId)) }, "Beta.jsonl:2"],
			[
				{ name: beta.name, text: replaceLine(beta.text, betaLines.length - 2, (line) => line.replace('"parentId":"', '"parentId":"x')) },
				`Beta.jsonl:${betaLines.length - 1}`,
			],
			[
				{ name: gamma.name, text: replaceLine(gamma.text, gammaNotice, (line) => line.replace('"parentId":"', '"parentId":"x')) },
				`Gamma.jsonl:${gammaNotice + 1}`,
			],
		];
		for (const [sibling, at] of tampered) {
			const siblings = [alpha, beta, gamma].map((original) => (original.name === sibling.name ? sibling : original));
			expect(siblingViolations(siblings).map((violation) => violation.at)).toEqual([at]);
		}
	});

	test('from: "self" replicates the caller prefix and records sourceAgent in the replica file', async () => {
		const selfForkInput = {
			context: "self trace",
			tasks: [{ name: "SelfChild", from: "self", task: "inspect self", workspace: "shared" }],
		};
		const selfScript = (request: WireRequest): Reply => {
			if (lastMessageMentions(request, "FORK-SELF")) return { kind: "call", id: FORK_CALL, name: "fork_task", input: selfForkInput };
			if (lastMessageIsToolResult(request)) return { kind: "text", text: "parent done" };
			if (lastMessageMentions(request, "TURN-ONE")) return { kind: "text", text: "ack TURN-ONE" };
			return { kind: "text", text: "child done" };
		};
		const host = await forkHost(selfScript);
		hosts.push(host);
		const parent = await host.parent([parentRequestShaping]);
		await parent.session.prompt("TURN-ONE");
		await parent.session.prompt("FORK-SELF");
		const forkRequest = requestAt(host, 1);
		const parentNext = requestAt(host, 2);
		const inherited = forkRequest.messages.length + 1;
		expect(toolOutcome(parent.session.agent.state.messages, FORK_CALL)).toEqual({ isError: false, text: "dispatched" });
		expect(host.spawned).toEqual(["SelfChild"]);
		const replica = await readReplicaFile(replicaFilePath(path.join(host.artifactsDir(), "SelfChild.jsonl")));
		expect(replica?.sourceAgent).toBe("main");
		const childRequest = await firstChildRequest(host, "SelfChild");
		expect(wirePrefixViolations(parentNext, inherited, childRequest)).toEqual([]);
		expect(JSON.stringify(childRequest.messages.slice(inherited))).toContain("assignment for SelfChild");
		expect(host.errors).toEqual([]);
	});
});

describe("upstream drift the trace host cannot see", () => {
	test("each substituted input source is registered with the drift it hides and a backstop that exists", async () => {
		const host = await forkHost(script);
		hosts.push(host);
		const parent = await host.parent();
		expect(parent.session.model?.api).toBe(EXERCISED_API);
		const files = Object.values(BLIND_SPOTS).flatMap((spot: BlindSpot) =>
			spot.backstops.flatMap((backstop) => (backstop.kind === "repository" ? [backstop.file] : [])),
		);
		const missing: string[] = [];
		for (const file of files) if (!(await Bun.file(path.join(import.meta.dir, "..", file)).exists())) missing.push(file);
		expect(missing).toEqual([]);
	});
});
