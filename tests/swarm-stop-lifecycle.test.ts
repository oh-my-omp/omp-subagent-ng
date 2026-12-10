import { Database } from "bun:sqlite";
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { AgentSession, ModelRegistry, SessionManager, Settings } from "@oh-my-pi/pi-coding-agent";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { logger } from "@oh-my-pi/pi-utils";
import { stubExtensionApi, stubExtensionContext } from "../omomp-shared/host-stub.ts";
import { assistantToolCall, loadExtension, MAIN_AGENT } from "./extension-harness.ts";

const tempDirs: string[] = [];
afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const db = new Database(":memory:");
const modelRegistry = new ModelRegistry(new AuthStorage(new SqliteAuthCredentialStore(db)));
const sessions: AgentSession[] = [];
function createSession(asyncJobManager?: AsyncJobManager) {
	const session = new AgentSession({
		agent: new Agent(),
		settings: Settings.isolated(),
		sessionManager: SessionManager.inMemory(process.cwd()),
		modelRegistry,
		asyncJobManager,
	});
	sessions.push(session);
	return session;
}
afterEach(async () => {
	for (const session of sessions.splice(0)) await session.dispose();
});
afterAll(() => db.close());

import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentToolResult } from "@oh-my-pi/pi-coding-agent";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { getAgentTombstonePath } from "@oh-my-pi/pi-coding-agent/registry/agent-tombstone";

import { registerSubagentProgress } from "../extensions/fork-task/subagent-progress.ts";
import { type Brief, paramsSchema } from "../extensions/swarm/brief.ts";
import { evaluateOrchestratorConflicts } from "../extensions/swarm/conflict.ts";
import { executeSwarmMessage } from "../extensions/swarm/messages.ts";

const BRIEF = paramsSchema.parse({
	goal: "Review PR 19",
	request: "review the PR",
	deliverable: "a review comment",
	aspects: ["diff"],
	difficulty: "routine",
	stakes: "decide",
	surface: "one PR",
	verify: "none",
	changes: "none",
});

afterEach(() => {
	AgentLifecycleManager.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
});

type Live = { readonly id: string; readonly sessionFile: string; readonly calls: string[] };

function swarmSession() {
	const dir = mkdtempSync(join(tmpdir(), "swarm-stop-lifecycle-"));
	tempDirs.push(dir);
	const manager = new AsyncJobManager({});
	const registry = AgentRegistry.global();
	const parent = createSession(manager);
	const ctx = stubExtensionContext({ agent: MAIN_AGENT, sessionManager: parent.sessionManager });
	registry.register({ id: "Main", displayName: "Main", kind: "main", status: "running", session: parent });
	const briefs = new Map<string, Brief>();
	const briefsByParent = new WeakMap<object, Map<string, Brief>>([[parent, briefs]]);
	const asked: string[] = [];

	const spawn = (id: string, parentId: string, agent: string): Live => {
		const calls: string[] = [];
		const session = createSession();
		Object.defineProperty(session, "runStartedAt", { value: Date.now() });
		session.runEphemeralTurn = async () => {
			asked.push(id);
			return { replyText: `${id} is still working`, assistantMessage: assistantToolCall(id, "read", {}) };
		};
		const abort = session.abort.bind(session);
		session.abort = async (options) => {
			calls.push("abort");
			await abort(options);
		};
		const dispose = session.dispose.bind(session);
		session.dispose = async (options) => {
			calls.push("dispose");
			await dispose(options);
		};
		const sessionFile = join(dir, `${id}.jsonl`);
		writeFileSync(sessionFile, "");
		registry.register({
			id,
			displayName: agent,
			kind: "sub",
			parentId,
			status: "running",
			sessionFile,
			session: session,
		});
		manager.register(
			"task",
			`${id} run`,
			({ signal }) => {
				const run = Promise.withResolvers<string>();
				signal.addEventListener("abort", () => run.resolve("aborted"), { once: true });
				return run.promise;
			},
			{ id, ownerId: parentId, agentId: id },
		);
		if (agent === "swarm:orchestrator") briefs.set(id, BRIEF);
		return { id, sessionFile, calls };
	};

	const message = (raw: Record<string, string>, sent: string[] = []): Promise<AgentToolResult<unknown>> =>
		executeSwarmMessage(briefsByParent, new Set(), `call-${raw.to}`, raw, undefined, undefined, ctx, {
			send: async (to, content) => {
				sent.push(`${to}: ${content}`);
				return { content: [{ type: "text", text: "ok" }] };
			},
		});

	return { registry, manager, parent, ctx, briefs, asked, spawn, message };
}

describe("a stopped orchestrator leaves the live agent set for good", () => {
	test("swarm_message stop aborts the turn, disposes the session, cancels the job and leaves a killed row whose transcript stays", async () => {
		const { registry, manager, briefs, spawn, message } = swarmSession();
		const orchestrator = spawn("Pr19Review", "Main", "swarm:orchestrator");

		const result = await message({ to: orchestrator.id, kind: "stop", content: "budget exceeded; Main takes over" });

		expect(result.isError).not.toBe(true);
		expect(result.content[0]).toEqual({
			type: "text",
			text: "Stopped orchestrator `Pr19Review` (budget exceeded; Main takes over). Its transcript stays at history://Pr19Review.",
		});
		expect(orchestrator.calls).toEqual(["abort", "dispose"]);
		expect(manager.getJob(orchestrator.id)?.status).toBe("cancelled");
		const ref = registry.get(orchestrator.id);
		expect(ref?.status).toBe("aborted");
		expect(ref?.session).toBeNull();
		expect(ref === undefined ? true : registry.isRunning(ref)).toBe(false);
		expect(ref?.sessionFile).toBe(orchestrator.sessionFile);
		expect(existsSync(getAgentTombstonePath(orchestrator.sessionFile))).toBe(true);
		expect(briefs.has(orchestrator.id)).toBe(false);
	});

	test("a compaction after the stop asks the subagents still running and never the stopped orchestrator", async () => {
		const { registry, asked, spawn, message, ctx, parent } = swarmSession();
		const loaded = await loadExtension((api) =>
			registerSubagentProgress(stubExtensionApi({ on: api.on, events: api.events, logger: { ...logger, info: () => {} } }), () => {}),
		);
		const stopped = spawn("ReviewPR12", "Main", "swarm:orchestrator");
		spawn("ReviewPR13", "Main", "swarm:orchestrator");
		spawn("ReviewPR13.Worker", "ReviewPR13", "task:mid");

		expect((await message({ to: stopped.id, kind: "stop", content: "superseded" })).isError).not.toBe(true);
		await loaded.emit({ type: "session.compacting", sessionId: parent.sessionId, messages: parent.messages }, ctx);

		expect(asked).toEqual(["ReviewPR13", "ReviewPR13.Worker"]);
		expect(registry.get(stopped.id)?.sessionFile).toBe(stopped.sessionFile);
	});

	test("the conflict probe stops a dead orchestrator the same way and drops its brief", async () => {
		const { registry, manager, parent, ctx, briefs, spawn } = swarmSession();
		const hung = spawn("OrchHung", "Main", "swarm:orchestrator");

		const decision = await evaluateOrchestratorConflicts(ctx, parent, BRIEF, briefs, undefined, {
			timeoutMs: 30,
			probeSession: (_ref, _prompt, signal) => {
				const reply = Promise.withResolvers<string>();
				signal.addEventListener("abort", () => reply.reject(signal.reason), { once: true });
				return reply.promise;
			},
		});

		expect(decision).toMatchObject({ kind: "allow", killed: [{ kind: "dead", id: hung.id }] });
		expect(hung.calls).toEqual(["abort", "dispose"]);
		expect(manager.getJob(hung.id)?.status).toBe("cancelled");
		expect(registry.get(hung.id)?.status).toBe("aborted");
		expect(registry.get(hung.id)?.session).toBeNull();
		expect(briefs.has(hung.id)).toBe(false);
	});

	test("a fact for a running orchestrator is delivered and leaves its session and job running", async () => {
		const { registry, manager, spawn, message } = swarmSession();
		const live = spawn("OrchLive", "Main", "swarm:orchestrator");
		const sent: string[] = [];

		const result = await message({ to: live.id, kind: "fact", content: "API returns 404", source: "curl output" }, sent);

		expect(result.isError).not.toBe(true);
		expect(sent).toHaveLength(1);
		expect(sent[0]).toContain('<swarm-message kind="fact" from="Main">');
		expect(live.calls).toEqual([]);
		expect(manager.getJob(live.id)?.status).toBe("running");
		expect(registry.get(live.id)?.status).toBe("running");
	});
});
