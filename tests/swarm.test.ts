import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentRef, AgentRegistryApi } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import {
	checkMainSwarmWrite,
	checkOrchestratorToolCall,
	evaluateToolCallBoundary,
	isTerminalYieldInput,
} from "../extensions/swarm/boundary.ts";
import { assignmentOf, type Brief, paramsSchema, solutionSpaceOf } from "../extensions/swarm/brief.ts";
import {
	buildConflictProbePrompt,
	evaluateOrchestratorConflicts,
	formatConflictReport,
	formatKilledNotice,
	parseConflictReply,
} from "../extensions/swarm/conflict.ts";
import { executeSwarmMessage, formatTypedMessageEnvelope, parseSwarmMessage } from "../extensions/swarm/messages.ts";
import { orchestratorContext, runSwarmPreflight, runtimeEnvironmentLines } from "../extensions/swarm/preflight.ts";
import { mainToolSet, orchestrationRoom, orchestratorToolSet } from "../extensions/swarm/tools.ts";

const REGISTERED = new Set(["read", "bash", "task", "fork_task", "flow", "subagent_swarm", "swarm_message", "flow_split"]);

describe("main tool set", () => {
	test("swarm hides task, fork_task and flow and activates subagent_swarm and swarm_message", () => {
		expect(mainToolSet(["read", "task", "bash", "fork_task", "flow"], REGISTERED, "swarm")).toEqual([
			"read",
			"bash",
			"subagent_swarm",
			"swarm_message",
		]);
	});

	test("swarm leaves an already swapped set alone", () => {
		expect(mainToolSet(["read", "bash", "subagent_swarm", "swarm_message"], REGISTERED, "swarm")).toBeUndefined();
	});

	test("swarm hides a delegation tool that came back after the swap", () => {
		expect(mainToolSet(["read", "subagent_swarm", "swarm_message", "task"], REGISTERED, "swarm")).toEqual([
			"read",
			"subagent_swarm",
			"swarm_message",
		]);
	});

	test("direct restores the registered delegation tools when swarm tools were active", () => {
		expect(
			mainToolSet(
				["read", "subagent_swarm", "swarm_message"],
				new Set(["read", "task", "flow", "subagent_swarm", "swarm_message"]),
				"direct",
			),
		).toEqual(["read", "task", "flow"]);
	});

	test("direct changes nothing when swarm tools were never active", () => {
		expect(mainToolSet(["read", "task", "fork_task", "flow"], REGISTERED, "direct")).toBeUndefined();
	});

	test("orchestratorToolSet strips wait, edit, ast_edit, and delete", () => {
		expect(orchestratorToolSet(["read", "write", "wait", "edit", "ast_edit", "delete", "task", "flow"])).toEqual([
			"read",
			"write",
			"task",
			"flow",
		]);
		expect(orchestratorToolSet(["read", "write", "task", "flow"])).toBeUndefined();
	});
});

describe("orchestration room", () => {
	test.each([
		[1, 0, false],
		[0, 0, false],
		[2, 0, true],
		[3, 0, true],
		[2, 1, false],
		[-1, 0, true],
		[-1, 5, true],
	])("task.maxRecursionDepth %d at depth %d → %p", (max, depth, room) => {
		expect(orchestrationRoom(max, depth)).toBe(room);
	});
});

const BRIEF = {
	goal: "Decide whether the cache layer can be removed",
	request: "能不能删掉缓存层？\n\n先看看谁在用",
	deliverable: "A report at local://cache.md",
	aspects: ["callers of the cache", "hit rates in the logs"],
	difficulty: "subtle",
	stakes: "decide",
	surface: "src/cache (12 files), 3 services",
	verify: "bun test",
	changes: "none",
} as const;

describe("brief", () => {
	test("every given field reaches the orchestrator's assignment", () => {
		const brief: Brief = paramsSchema.parse({
			...BRIEF,
			known: [{ fact: "only api uses Cache.get", source: "src/api.ts:40" }],
			hardPart: "the name Cache is reused by an unrelated LRU",
			shared: "src/cache/index.ts",
			constraints: ["do not push"],
		});
		const assignment = assignmentOf(brief);
		for (const piece of [
			"Decide whether the cache layer can be removed",
			"> 能不能删掉缓存层？",
			"> 先看看谁在用",
			"A report at local://cache.md",
			"1. callers of the cache",
			"2. hit rates in the logs",
			"only api uses Cache.get (src/api.ts:40)",
			"the name Cache is reused by an unrelated LRU",
			"src/cache (12 files), 3 services",
			"src/cache/index.ts",
			"bun test",
			"- do not push",
		]) {
			expect(assignment).toContain(piece);
		}
	});

	test("solutionSpaceOf never demotes the orchestrator to routine labour", () => {
		const routineBrief = paramsSchema.parse({ ...BRIEF, difficulty: "routine" });
		const space = solutionSpaceOf(routineBrief);
		expect(space).not.toContain("routine");
		expect(space).not.toContain("labour");
		expect(space).toContain("subtle multi-agent orchestration");

		const openBrief = paramsSchema.parse({ ...BRIEF, difficulty: "open", hardPart: "cyclic imports" });
		expect(solutionSpaceOf(openBrief)).toContain("open multi-agent orchestration");
		expect(solutionSpaceOf(openBrief)).toContain("cyclic imports");
	});

	test("an omitted optional field leaves no section behind", () => {
		const assignment = assignmentOf(paramsSchema.parse(BRIEF));
		expect(assignment).not.toContain("# Known");
		expect(assignment).not.toContain("# Shared reading");
		expect(assignment).not.toContain("# Constraints");
	});

	test("a brief without aspects is refused", () => {
		expect(paramsSchema.safeParse({ ...BRIEF, aspects: [] }).success).toBe(false);
	});

	test("an unknown difficulty is refused", () => {
		expect(paramsSchema.safeParse({ ...BRIEF, difficulty: "hard" }).success).toBe(false);
	});

	test("appends Runtime environment lines when provided", () => {
		const assignment = assignmentOf(paramsSchema.parse(BRIEF), ["Dispatch tools: `task` and `flow` are available."]);
		expect(assignment).toContain("# Runtime environment");
		expect(assignment).toContain("- Dispatch tools: `task` and `flow` are available.");
	});
});

describe("swarm preflight", () => {
	test("reports missing fork_task, non-git cwd isolation limit, and discovered project agents", async () => {
		const dir = mkdtempSync(join(tmpdir(), "swarm-preflight-nogit-"));
		try {
			const agentsDir = join(dir, ".omp", "agents");
			mkdirSync(agentsDir, { recursive: true });
			writeFileSync(
				join(agentsDir, "astra.md"),
				"---\nname: astra\ndescription: Custom worker\nmodel: futureppo-pool/gpt-6.2-astra:xhigh\n---\nWork.\n",
			);
			const preflight = await runSwarmPreflight(dir, false);
			expect(preflight.hasForkTask).toBe(false);
			expect(preflight.gitRoot).toBeUndefined();
			expect(preflight.customAgents.some((agent) => agent.name === "astra" && agent.source === "project")).toBe(true);

			expect(orchestratorContext(false)).toContain("`fork_task` is not registered");
			expect(orchestratorContext(true)).toContain("`task`, `fork_task` and `flow`");

			const lines = runtimeEnvironmentLines(preflight, "files");
			expect(lines.join("\n")).toContain("`fork_task` is not registered");
			expect(lines.join("\n")).toContain("not inside a Git repository");
			expect(lines.join("\n")).toContain("`astra` (project, model: futureppo-pool/gpt-6.2-astra:xhigh)");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("detects git root inside a real repository", async () => {
		const dir = mkdtempSync(join(tmpdir(), "swarm-preflight-git-"));
		try {
			Bun.spawnSync(["git", "-C", dir, "init"], { stdout: "ignore", stderr: "ignore" });
			const preflight = await runSwarmPreflight(dir, true);
			expect(preflight.gitRoot).toBeDefined();
			const lines = runtimeEnvironmentLines(preflight, "files");
			expect(lines.join("\n")).toContain("Git isolation root:");
			expect(lines.join("\n")).not.toContain("not inside a Git repository");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

function fakeRegistry(refs: readonly AgentRef[]): AgentRegistryApi {
	const map = new Map(refs.map((ref) => [ref.id, ref]));
	return {
		get: (id: string) => map.get(id),
		list: () => [...map.values()],
	} as unknown as AgentRegistryApi;
}

function fakeRef(partial: {
	readonly id: string;
	readonly parentId?: string;
	readonly kind?: "main" | "sub";
	readonly name?: string;
	readonly status?: "running" | "idle" | "parked";
	readonly createdAt?: number;
	readonly aborted?: string[];
	readonly hasSession?: boolean;
}): AgentRef {
	const session =
		partial.hasSession === false
			? null
			: {
					messages: [{ role: "user", content: "work" }],
					abort: async (opts?: { reason?: string }) => {
						partial.aborted?.push(opts?.reason ?? "abort");
					},
				};
	return {
		id: partial.id,
		parentId: partial.parentId,
		kind: partial.kind ?? "sub",
		displayName: partial.name ?? "swarm:orchestrator",
		status: partial.status ?? "running",
		createdAt: partial.createdAt ?? Date.now() - 30_000,
		session,
	} as unknown as AgentRef;
}

describe("multi-orchestrator conflict probe", () => {
	test("parses structured 3-line and JSON replies, treating unparseable replies as dead", () => {
		expect(parseConflictReply("OrchA", "VERDICT: UNRELATED\nCURRENT_WORK: Auditing auth\nREASON: Different directory")).toEqual({
			kind: "unrelated",
			id: "OrchA",
			currentWork: "Auditing auth",
		});

		expect(
			parseConflictReply("OrchB", "**VERDICT**: `RELATED`\nCURRENT_WORK: Editing src/cache.ts\nREASON: Both touch cache layer"),
		).toEqual({ kind: "related", id: "OrchB", currentWork: "Editing src/cache.ts", reason: "Both touch cache layer" });

		expect(
			parseConflictReply("OrchC", JSON.stringify({ verdict: "RELATED", currentWork: "Porting UI", reason: "Same component" })),
		).toEqual({ kind: "related", id: "OrchC", currentWork: "Porting UI", reason: "Same component" });

		expect(parseConflictReply("OrchD", "maybe? not sure").kind).toBe("dead");
		expect(parseConflictReply("OrchE", "").kind).toBe("dead");
	});

	test("allows spawning Nth orchestrator when all N-1 running orchestrators report UNRELATED", async () => {
		const brief = paramsSchema.parse(BRIEF);
		const refA = fakeRef({ id: "OrchA", parentId: "Main" });
		const refB = fakeRef({ id: "OrchB", parentId: "Main" });
		const finished = fakeRef({ id: "OrchDone", parentId: "Main", status: "idle" });
		const probed: string[] = [];
		const decision = await evaluateOrchestratorConflicts(
			{ agent: { id: "Main", kind: "main", depth: 0, name: "Main" } } as never,
			{ asyncJobManager: { getJob: () => ({ status: "running" }), cancel: () => true } } as never,
			brief,
			new Map(),
			undefined,
			{
				registry: fakeRegistry([refA, refB, finished]),
				probeSession: async (ref) => {
					probed.push(ref.id);
					return "VERDICT: UNRELATED\nCURRENT_WORK: Disjoint subsystem\nREASON: No overlap";
				},
			},
		);
		expect(probed.sort()).toEqual(["OrchA", "OrchB"]);
		expect(decision).toEqual({ kind: "allow", killed: [] });
	});

	test("aggregates conflict reports from multiple running orchestrators and blocks spawn", async () => {
		const brief = paramsSchema.parse(BRIEF);
		const refA = fakeRef({ id: "OrchA", parentId: "Main" });
		const refB = fakeRef({ id: "OrchB", parentId: "Main" });
		const decision = await evaluateOrchestratorConflicts(
			{ agent: { id: "Main", kind: "main", depth: 0, name: "Main" } } as never,
			{ asyncJobManager: { getJob: () => ({ status: "running" }), cancel: () => true } } as never,
			brief,
			new Map(),
			undefined,
			{
				registry: fakeRegistry([refA, refB]),
				probeSession: async (ref) => `VERDICT: RELATED\nCURRENT_WORK: ${ref.id} editing cache\nREASON: ${ref.id} owns src/cache`,
			},
		);
		expect(decision.kind).toBe("conflict");
		if (decision.kind === "conflict") {
			expect(decision.related.map((r) => r.id).sort()).toEqual(["OrchA", "OrchB"]);
			const report = formatConflictReport(decision.related, decision.killed);
			expect(report).toContain("OrchA");
			expect(report).toContain("OrchB");
			expect(report).toContain("OrchA owns src/cache");
			expect(report).toContain("OrchB owns src/cache");
		}
	});

	test("treats timed-out or throwing orchestrator as dead, cancels it, and allows spawn when live peers are unrelated", async () => {
		const brief = paramsSchema.parse(BRIEF);
		const aborted: string[] = [];
		const cancelled: string[] = [];
		const refAlive = fakeRef({ id: "OrchAlive", parentId: "Main" });
		const refHung = fakeRef({ id: "OrchHung", parentId: "Main", aborted });
		const briefs = new Map<string, Brief>([
			["OrchAlive", brief],
			["OrchHung", brief],
		]);
		const decision = await evaluateOrchestratorConflicts(
			{ agent: { id: "Main", kind: "main", depth: 0, name: "Main" } } as never,
			{
				asyncJobManager: {
					getJob: () => ({ status: "running" }),
					getRunningJobs: () => [{ id: "OrchHung", type: "task", agentId: "OrchHung", ownerId: "Main", status: "running" }],
					cancel: (id: string) => {
						cancelled.push(id);
						return true;
					},
				},
			} as never,
			brief,
			briefs,
			undefined,
			{
				registry: fakeRegistry([refAlive, refHung]),
				timeoutMs: 30,
				probeSession: async (ref, _prompt, signal) => {
					if (ref.id === "OrchHung") {
						await new Promise((_resolve, reject) => {
							signal.addEventListener("abort", () => reject(signal.reason), { once: true });
						});
					}
					return "VERDICT: UNRELATED\nCURRENT_WORK: Docs\nREASON: Disjoint";
				},
			},
		);
		expect(decision.kind).toBe("allow");
		expect(decision.killed.map((k) => k.id)).toEqual(["OrchHung"]);
		expect(cancelled).toEqual(["OrchHung"]);
		expect(aborted.length).toBe(1);
		expect(briefs.has("OrchHung")).toBe(false);
		expect(formatKilledNotice(decision.killed)).toContain("OrchHung");
	});

	test("booting same-turn orchestrator without attached session falls back to brief judge instead of being killed", async () => {
		const briefA = paramsSchema.parse(BRIEF);
		const briefB = paramsSchema.parse({ ...BRIEF, goal: "Also audit src/cache" });
		const refBooting = fakeRef({ id: "OrchBoot", parentId: "Main", hasSession: false, createdAt: Date.now() });
		const decision = await evaluateOrchestratorConflicts(
			{ agent: { id: "Main", kind: "main", depth: 0, name: "Main" } } as never,
			{ asyncJobManager: { getJob: () => ({ status: "running" }), cancel: () => true } } as never,
			briefB,
			new Map([["OrchBoot", briefA]]),
			undefined,
			{
				registry: fakeRegistry([refBooting]),
				judgeBootingBrief: async () => "VERDICT: RELATED\nCURRENT_WORK: Cache audit\nREASON: Duplicate cache audit",
			},
		);
		expect(decision.kind).toBe("conflict");
		if (decision.kind === "conflict") {
			expect(decision.related[0]?.id).toBe("OrchBoot");
			expect(decision.killed).toEqual([]);
		}
	});

	test("buildConflictProbePrompt distinguishes independent read-only reviews and includes priorBrief when given", () => {
		const prompt = buildConflictProbePrompt(paramsSchema.parse(BRIEF), paramsSchema.parse(BRIEF));
		expect(prompt).toContain("independent read-only review/audit");
		expect(prompt).toContain("<your-assigned-brief>");
		expect(prompt).toContain("<incoming-swarm-request>");
	});
});

describe("typed swarm_message", () => {
	test("validates message kinds and rejects grandchild ids or fact without source", () => {
		expect(parseSwarmMessage({ to: "Orch.Child", kind: "answer", content: "Yes" }).kind).toBe("error");
		expect(parseSwarmMessage({ to: "Orch", kind: "fact", content: "API returns 404" }).kind).toBe("error");

		const fact = parseSwarmMessage({ to: "Orch", kind: "fact", content: "API returns 404", source: "curl output" });
		expect(fact.kind).toBe("ok");
		if (fact.kind === "ok" && fact.message.kind === "fact") {
			const env = formatTypedMessageEnvelope(fact.message);
			expect(env).toContain('<swarm-message kind="fact" from="Main">');
			expect(env).toContain("<orchestrator-boundary>");
			expect(env).toContain("Source: curl output");
		}
	});

	test("refuses finished orchestrators and cancels cleanly on stop", async () => {
		const cancelled: string[] = [];
		const aborted: string[] = [];
		const liveRef = fakeRef({ id: "OrchLive", parentId: "Main", status: "running", aborted });
		const idleRef = fakeRef({ id: "OrchDone", parentId: "Main", status: "idle" });
		const parentSession = {
			sessionManager: { getSessionFile: () => undefined },
			asyncJobManager: {
				getJob: (id: string) => ({ status: id === "OrchLive" ? "running" : "completed" }),
				getRunningJobs: () => [{ id: "OrchLive", type: "task", agentId: "OrchLive", ownerId: "Main", status: "running" }],
				cancel: (id: string) => {
					cancelled.push(id);
					return true;
				},
			},
		};
		const mainRef = { id: "Main", kind: "main", session: parentSession } as unknown as AgentRef;
		const registry = fakeRegistry([mainRef, liveRef, idleRef]);

		const origGet = (await import("@oh-my-pi/pi-coding-agent/registry/agent-registry")).AgentRegistry.global;
		const ctx = { agent: { id: "Main", kind: "main", depth: 0, name: "Main" } } as never;
		void origGet;

		const sent: { to: string; message: string }[] = [];
		const briefs = new WeakMap<object, Map<string, Brief>>();
		const map = new Map<string, Brief>([["OrchLive", paramsSchema.parse(BRIEF)]]);
		briefs.set(parentSession, map);

		const globalReg = (await import("@oh-my-pi/pi-coding-agent/registry/agent-registry")).AgentRegistry.global();
		const prevMain = globalReg.get("Main");
		if (!prevMain) {
			globalReg.register(mainRef);
		}
		const inFlight = new Set<string>();
		try {
			const resIdle = await executeSwarmMessage(
				briefs,
				inFlight,
				"call-idle",
				{ to: "OrchDone", kind: "scope_change", content: "Add X" },
				undefined,
				undefined,
				ctx,
				{ registry },
			);
			expect(resIdle.isError).toBe(true);
			expect((resIdle.content[0] as { text: string }).text).toContain("not running");

			const resOk = await executeSwarmMessage(
				briefs,
				inFlight,
				"call-ok",
				{ to: "OrchLive", kind: "answer", question: "Use SQLite?", content: "Yes, SQLite." },
				undefined,
				undefined,
				ctx,
				{
					registry,
					send: async (to, content) => {
						sent.push({ to, message: content });
						return { content: [{ type: "text", text: "ok" }] };
					},
				},
			);
			expect(resOk.isError).not.toBe(true);
			expect(sent[0]?.to).toBe("OrchLive");
			expect(sent[0]?.message).toContain('<swarm-message kind="answer" from="Main">');

			const resStop = await executeSwarmMessage(
				briefs,
				inFlight,
				"call-stop",
				{ to: "OrchLive", kind: "stop", content: "User changed direction" },
				undefined,
				undefined,
				ctx,
				{ registry },
			);
			expect(resStop.isError).not.toBe(true);
			expect(cancelled).toEqual(["OrchLive"]);
			expect(aborted.length).toBe(1);
			expect(map.has("OrchLive")).toBe(false);
		} finally {
			if (!prevMain) globalReg.unregister("Main");
		}
	});
});

describe("hard boundaries", () => {
	test("orchestrator cannot write repo files or call edit/ast_edit/delete, but may write local://, agent://, proc://", () => {
		const reg = fakeRegistry([]);
		expect(checkOrchestratorToolCall("edit", { path: "src/a.ts" }, "Orch", reg).kind).toBe("block");
		expect(checkOrchestratorToolCall("ast_edit", { path: "src/a.ts" }, "Orch", reg).kind).toBe("block");
		expect(checkOrchestratorToolCall("delete", { path: "src/a.ts" }, "Orch", reg).kind).toBe("block");
		expect(checkOrchestratorToolCall("write", { path: "src/a.ts", content: "x" }, "Orch", reg).kind).toBe("block");
		expect(checkOrchestratorToolCall("write", { path: "/tmp/out.ts", content: "x" }, "Orch", reg).kind).toBe("block");
		expect(checkOrchestratorToolCall("write", { path: "local://report.md", content: "x" }, "Orch", reg).kind).toBe("allow");
		expect(checkOrchestratorToolCall("write", { path: "agent://Orch.Child", content: "x" }, "Orch", reg).kind).toBe("allow");
		expect(checkOrchestratorToolCall("write", { path: "proc://Orch.Child/kill", content: "" }, "Orch", reg).kind).toBe("allow");
	});

	test("orchestrator cannot submit terminal yield while children are running, but incremental yield is allowed", () => {
		const regWithRunning = fakeRegistry([fakeRef({ id: "Orch.Worker1", parentId: "Orch", name: "task:mid", status: "running" })]);
		const regAllIdle = fakeRegistry([fakeRef({ id: "Orch.Worker1", parentId: "Orch", name: "task:mid", status: "idle" })]);

		expect(isTerminalYieldInput({ type: "result", data: { result: "done", evidence: "x", open: "" } })).toBe(true);
		expect(isTerminalYieldInput({ type: ["evidence"], data: "partial" })).toBe(false);
		expect(isTerminalYieldInput({ key: "k", data: "partial" })).toBe(false);
		expect(isTerminalYieldInput({ error: "fatal failure" })).toBe(false);

		const blocked = checkOrchestratorToolCall("yield", { type: "result", data: { result: "done" } }, "Orch", regWithRunning);
		expect(blocked.kind).toBe("block");
		if (blocked.kind === "block") expect(blocked.reason).toContain("Orch.Worker1");

		expect(checkOrchestratorToolCall("yield", { type: ["evidence"], data: "partial" }, "Orch", regWithRunning).kind).toBe("allow");
		expect(checkOrchestratorToolCall("yield", { type: "result", data: { result: "done" } }, "Orch", regAllIdle).kind).toBe("allow");
	});

	test("main in swarm mode cannot message grandchildren or send free-form IRC to orchestrators, but control subpaths pass", () => {
		const reg = fakeRegistry([
			fakeRef({ id: "NativePort", parentId: "Main", name: "swarm:orchestrator", status: "running" }),
			fakeRef({ id: "NativePort.Layout", parentId: "NativePort", name: "astra", status: "running" }),
		]);

		const gcBlock = checkMainSwarmWrite("write", { path: "agent://NativePort.Layout", content: "hi" }, "Main", reg);
		expect(gcBlock.kind).toBe("block");
		if (gcBlock.kind === "block") expect(gcBlock.reason).toContain("swarm_message");

		const orchBlock = checkMainSwarmWrite("write", { path: "agent://NativePort", content: "do it yourself" }, "Main", reg);
		expect(orchBlock.kind).toBe("block");
		if (orchBlock.kind === "block") expect(orchBlock.reason).toContain("swarm_message");

		expect(checkMainSwarmWrite("write", { path: "agent://NativePort/effort", content: "xhigh" }, "Main", reg).kind).toBe("allow");
		expect(checkMainSwarmWrite("write", { path: "src/app.ts", content: "ok" }, "Main", reg).kind).toBe("allow");

		expect(
			evaluateToolCallBoundary(
				"write",
				{ path: "agent://NativePort", content: "direct mode" },
				{ agent: { id: "Main", kind: "main", depth: 0, name: "Main" } },
				false,
				reg,
			).kind,
		).toBe("allow");
	});
});
