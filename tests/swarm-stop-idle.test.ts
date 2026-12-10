import { Database } from "bun:sqlite";
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { AgentSession, ModelRegistry, SessionManager, Settings } from "@oh-my-pi/pi-coding-agent";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { stubExtensionContext } from "../omomp-shared/host-stub.ts";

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

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentToolResult } from "@oh-my-pi/pi-coding-agent";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";

import { type Brief, paramsSchema } from "../extensions/swarm/brief.ts";
import { executeSwarmMessage, type SwarmMessageKind } from "../extensions/swarm/messages.ts";

const BRIEF = paramsSchema.parse({
	goal: "Review PR 670 incrementally",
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

type Orchestrator = { readonly id: string; readonly calls: string[] };

function swarmSession() {
	const dir = mkdtempSync(join(tmpdir(), "swarm-stop-idle-"));
	tempDirs.push(dir);
	const manager = new AsyncJobManager({});
	const registry = AgentRegistry.global();
	const parent = createSession(manager);
	registry.register({ id: "Main", displayName: "Main", kind: "main", status: "running", session: parent });
	const briefs = new Map<string, Brief>();
	const briefsByParent = new WeakMap<object, Map<string, Brief>>([[parent, briefs]]);
	const delivered: string[] = [];

	const spawn = (
		id: string,
		status: "running" | "idle" | "aborted",
		options: { readonly parentId?: string; readonly agent?: string } = {},
	): Orchestrator => {
		const calls: string[] = [];
		const session = createSession();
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
			displayName: options.agent ?? "swarm:orchestrator",
			kind: "sub",
			parentId: options.parentId ?? "Main",
			status,
			sessionFile,
			session: status === "aborted" ? null : session,
		});
		briefs.set(id, BRIEF);
		return { id, calls };
	};

	const message = (to: string, kind: SwarmMessageKind, caller: "main" | "sub" = "main"): Promise<AgentToolResult<unknown>> =>
		executeSwarmMessage(
			briefsByParent,
			new Set(),
			`call-${to}-${kind}`,
			kind === "fact" ? { to, kind, content: "API returns 404", source: "curl" } : { to, kind, content: "PR 670 merged; release it." },
			undefined,
			undefined,
			stubExtensionContext({ agent: { id: "Main", kind: caller, depth: 0, name: "Main" } }),
			{
				send: async (target) => {
					delivered.push(target);
					return { content: [{ type: "text", text: "ok" }] };
				},
			},
		);

	return { registry, manager, briefs, delivered, spawn, message };
}

const textOf = (result: AgentToolResult<unknown>): string => result.content.map((part) => (part.type === "text" ? part.text : "")).join("");

describe("swarm_message stop admits orchestrators in their idle keep-alive", () => {
	test("stop on an idle orchestrator succeeds, ends its keep-alive and disposes its session", async () => {
		const { registry, manager, briefs, spawn, message } = swarmSession();
		const idle = spawn("ReviewPr670Incr", "idle");
		manager.register("task", "orchestrator run", async () => "reviewed", { id: idle.id, ownerId: "Main", agentId: idle.id });
		await manager.getJob(idle.id)?.promise;
		AgentLifecycleManager.global().adopt(idle.id, { idleTtlMs: 600_000 });

		const result = await message(idle.id, "stop");

		expect(result.isError).not.toBe(true);
		expect(textOf(result)).toStartWith("Stopped orchestrator `ReviewPr670Incr`");
		expect(textOf(result)).not.toContain("is not running");
		expect(textOf(result)).not.toContain("Do not revive finished orchestrators");
		expect(registry.get(idle.id)?.status).toBe("aborted");
		expect(registry.get(idle.id)?.session).toBeNull();
		expect(AgentLifecycleManager.global().has(idle.id)).toBe(false);
		expect(idle.calls).toEqual(["dispose"]);
		expect(briefs.has(idle.id)).toBe(false);
	});

	test("stop on a running orchestrator still cancels its job, aborts its turn and succeeds", async () => {
		const { manager, spawn, message } = swarmSession();
		const live = spawn("PR5Recheck", "running");
		manager.register(
			"task",
			"orchestrator run",
			({ signal }) => {
				const run = Promise.withResolvers<string>();
				signal.addEventListener("abort", () => run.resolve("aborted"), { once: true });
				return run.promise;
			},
			{ id: live.id, ownerId: "Main", agentId: live.id },
		);

		const result = await message(live.id, "stop");

		expect(result.isError).not.toBe(true);
		expect(textOf(result)).toStartWith("Stopped orchestrator `PR5Recheck`");
		expect(manager.getJob(live.id)?.status).toBe("cancelled");
		expect(live.calls[0]).toBe("abort");
	});

	test("answer, scope_change and fact to an idle or stopped orchestrator are refused and leave it as it was", async () => {
		const { registry, delivered, spawn, message } = swarmSession();
		const idle = spawn("OrchIdle", "idle");
		const stopped = spawn("OrchStopped", "aborted");

		for (const kind of ["answer", "scope_change", "fact"] as const) {
			const toIdle = await message(idle.id, kind);
			expect(toIdle.isError).toBe(true);
			expect(textOf(toIdle)).toContain("is not running (status: idle)");
			expect(textOf(toIdle)).toContain("Do not revive finished orchestrators with messages");
			const toStopped = await message(stopped.id, kind);
			expect(toStopped.isError).toBe(true);
			expect(textOf(toStopped)).toContain("is not running (status: aborted)");
		}
		expect(delivered).toEqual([]);
		expect(registry.get(idle.id)?.status).toBe("idle");
		expect(idle.calls).toEqual([]);
	});

	test("stop is still refused for an agent this session does not own as an orchestrator, and for a non-main caller", async () => {
		const { registry, spawn, message } = swarmSession();
		const foreign = spawn("OtherOrch", "idle", { parentId: "Elsewhere" });
		const worker = spawn("Worker", "idle", { agent: "task:low" });
		const mine = spawn("MineIdle", "idle");

		for (const target of [foreign, worker]) {
			const refused = await message(target.id, "stop");
			expect(refused.isError).toBe(true);
			expect(textOf(refused)).toBe(`swarm_message: \`${target.id}\` is not a swarm orchestrator owned by this session.`);
			expect(registry.get(target.id)?.status).toBe("idle");
			expect(target.calls).toEqual([]);
		}
		const fromSub = await message(mine.id, "stop", "sub");
		expect(fromSub.isError).toBe(true);
		expect(textOf(fromSub)).toBe("swarm_message: only the main agent may call `swarm_message`.");
		expect(registry.get(mine.id)?.status).toBe("idle");
	});
});
