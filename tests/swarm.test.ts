import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { AgentRegistry, type RegisterInput } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { orchestrationRoom } from "../extensions/_shared/delegation-mode.ts";
import {
	checkMainSwarmWrite,
	checkOrchestratorEval,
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
import swarm from "../extensions/swarm/index.ts";
import { executeSwarmMessage, formatTypedMessageEnvelope, parseSwarmMessage } from "../extensions/swarm/messages.ts";
import { orchestratorContext, runSwarmPreflight, runtimeEnvironmentLines } from "../extensions/swarm/preflight.ts";
import { mainToolSet, orchestratorToolSet } from "../extensions/swarm/tools.ts";
import { stubExtensionContext } from "../omomp-shared/host-stub.ts";
import { hostSessions, loadExtension, MAIN_AGENT } from "./extension-harness.ts";

const sessions = hostSessions();
afterEach(() => sessions.disposeAll());
afterAll(() => sessions.close());

const REGISTERED = new Set(["read", "bash", "task", "fork_task", "flow", "subagent_swarm", "swarm_message"]);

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

	test("orchestratorToolSet strips only wait, keeping edit, ast_edit and delete in the prefix its forks share", () => {
		expect(orchestratorToolSet(["read", "write", "wait", "edit", "ast_edit", "delete", "task", "flow"])).toEqual([
			"read",
			"write",
			"edit",
			"ast_edit",
			"delete",
			"task",
			"flow",
		]);
		expect(orchestratorToolSet(["read", "write", "edit", "task", "flow"])).toBeUndefined();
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

	test("changed paths reach the assignment only for file-changing work", () => {
		const editing = assignmentOf(paramsSchema.parse({ ...BRIEF, changes: "files", paths: ["src/cache", "docs/cache.md"] }));
		expect(editing).toContain("# Paths the work changes\n- src/cache\n- docs/cache.md");
		expect(assignmentOf(paramsSchema.parse({ ...BRIEF, paths: ["src/cache"] }))).not.toContain("# Paths the work changes");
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

function registryWith(inputs: readonly RegisterInput[]) {
	const registry = new AgentRegistry();
	for (const input of inputs) registry.register(input);
	return registry;
}

function orchestrator(input: {
	readonly id: string;
	readonly parentId: string;
	readonly name?: string;
	readonly status?: "running" | "idle";
	readonly createdAt?: number;
	readonly aborted?: string[];
	readonly hasSession?: boolean;
}): RegisterInput {
	const session = input.hasSession === false ? null : sessions.create();
	if (session) {
		session.agent.replaceMessages([{ role: "user", content: "work", timestamp: 0 }]);
		const abort = session.abort.bind(session);
		session.abort = async (options) => {
			input.aborted?.push(options?.reason ?? "abort");
			await abort(options);
		};
	}
	return {
		id: input.id,
		parentId: input.parentId,
		kind: "sub",
		displayName: input.name ?? "swarm:orchestrator",
		status: input.status ?? "running",
		createdAt: input.createdAt ?? Date.now() - 30_000,
		session,
	};
}

function withRunningJobs(...ids: string[]) {
	const manager = new AsyncJobManager({});
	for (const id of ids)
		manager.register(
			"task",
			id,
			({ signal }) => {
				const { promise, resolve } = Promise.withResolvers<string>();
				signal.addEventListener("abort", () => resolve("aborted"), { once: true });
				return promise;
			},
			{ id, agentId: id, ownerId: "Main" },
		);
	return manager;
}

describe("multi-orchestrator conflict probe", () => {
	test("parses structured 3-line and JSON replies, treating empty or unparseable replies as uncertain", () => {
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

		expect(parseConflictReply("OrchD", "maybe? not sure").kind).toBe("probe_busy_or_uncertain");
		expect(parseConflictReply("OrchE", "").kind).toBe("probe_busy_or_uncertain");
	});

	test("allows spawning Nth orchestrator when all N-1 running orchestrators report UNRELATED", async () => {
		const brief = paramsSchema.parse(BRIEF);
		const refA = orchestrator({ id: "OrchA", parentId: "Main" });
		const refB = orchestrator({ id: "OrchB", parentId: "Main" });
		const finished = orchestrator({ id: "OrchDone", parentId: "Main", status: "idle" });
		const probed: string[] = [];
		const decision = await evaluateOrchestratorConflicts(
			stubExtensionContext({ agent: MAIN_AGENT }),
			{ asyncJobManager: new AsyncJobManager({}) },
			brief,
			new Map(),
			undefined,
			{
				registry: registryWith([refA, refB, finished]),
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
		const refA = orchestrator({ id: "OrchA", parentId: "Main" });
		const refB = orchestrator({ id: "OrchB", parentId: "Main" });
		const decision = await evaluateOrchestratorConflicts(
			stubExtensionContext({ agent: MAIN_AGENT }),
			{ asyncJobManager: new AsyncJobManager({}) },
			brief,
			new Map(),
			undefined,
			{
				registry: registryWith([refA, refB]),
				probeSession: async (ref) => `VERDICT: RELATED\nCURRENT_WORK: ${ref.id} editing cache\nREASON: ${ref.id} owns src/cache`,
			},
		);
		expect(decision.kind).toBe("conflict");
		if (decision.kind === "conflict") {
			expect(decision.related.map((r) => r.id).sort()).toEqual(["OrchA", "OrchB"]);
			const report = formatConflictReport(decision.related, decision.uncertain, decision.killed);
			expect(report).toContain("OrchA");
			expect(report).toContain("OrchB");
			expect(report).toContain("OrchA owns src/cache");
			expect(report).toContain("OrchB owns src/cache");
		}
	});

	test("a live orchestrator whose probe times out or answers off-format is reported as uncertain and keeps running", async () => {
		const brief = paramsSchema.parse(BRIEF);
		const aborted: string[] = [];
		const manager = withRunningJobs("OrchAlive", "OrchHung", "OrchVague");
		const refAlive = orchestrator({ id: "OrchAlive", parentId: "Main" });
		const refHung = orchestrator({ id: "OrchHung", parentId: "Main", aborted });
		const refVague = orchestrator({ id: "OrchVague", parentId: "Main", aborted });
		const briefs = new Map<string, Brief>([
			["OrchAlive", brief],
			["OrchHung", brief],
			["OrchVague", brief],
		]);
		const decision = await evaluateOrchestratorConflicts(
			stubExtensionContext({ agent: MAIN_AGENT }),
			{ asyncJobManager: manager },
			brief,
			briefs,
			undefined,
			{
				registry: registryWith([refAlive, refHung, refVague]),
				timeoutMs: 30,
				probeSession: async (ref, _prompt, signal) => {
					if (ref.id === "OrchHung") {
						const { promise, reject } = Promise.withResolvers<never>();
						signal.addEventListener("abort", () => reject(signal.reason), { once: true });
						await promise;
					}
					if (ref.id === "OrchVague") return "I am busy editing src/cache.ts, ask later";
					return "VERDICT: UNRELATED\nCURRENT_WORK: Docs\nREASON: Disjoint";
				},
			},
		);
		expect(decision.kind).toBe("conflict");
		if (decision.kind !== "conflict") return;
		expect(decision.related).toEqual([]);
		expect(decision.uncertain.map((item) => item.id).sort()).toEqual(["OrchHung", "OrchVague"]);
		expect(decision.killed).toEqual([]);
		expect(manager.getJob("OrchHung")?.status).toBe("running");
		expect(manager.getJob("OrchVague")?.status).toBe("running");
		expect(aborted).toEqual([]);
		expect(briefs.has("OrchHung")).toBe(true);
		const report = formatConflictReport(decision.related, decision.uncertain, decision.killed);
		expect(report).toContain("probe_busy_or_uncertain");
		expect(report).toContain("were not stopped");
		expect(report).toContain("`swarm_message` kind `stop`");
		expect(report).toContain("conflict probe timed out after 30ms");
	});

	test("an orchestrator whose job is gone or settled is stopped when its probe fails, and live unrelated peers allow the spawn", async () => {
		const brief = paramsSchema.parse(BRIEF);
		const aborted: string[] = [];
		const manager = withRunningJobs("OrchAlive");
		const refAlive = orchestrator({ id: "OrchAlive", parentId: "Main" });
		const refOrphan = orchestrator({ id: "OrchOrphan", parentId: "Main", aborted });
		const briefs = new Map<string, Brief>([
			["OrchAlive", brief],
			["OrchOrphan", brief],
		]);
		const decision = await evaluateOrchestratorConflicts(
			stubExtensionContext({ agent: MAIN_AGENT }),
			{ asyncJobManager: manager },
			brief,
			briefs,
			undefined,
			{
				registry: registryWith([refAlive, refOrphan]),
				probeSession: async (ref) => {
					if (ref.id === "OrchOrphan") throw new Error("provider returned 503");
					return "VERDICT: UNRELATED\nCURRENT_WORK: Docs\nREASON: Disjoint";
				},
			},
		);
		expect(decision).toEqual({ kind: "allow", killed: [{ id: "OrchOrphan", reason: "provider returned 503" }] });
		expect(aborted.length).toBe(1);
		expect(briefs.has("OrchOrphan")).toBe(false);
		expect(manager.getJob("OrchAlive")?.status).toBe("running");
		expect(formatKilledNotice(decision.killed)).toContain("OrchOrphan");
	});

	test("booting same-turn orchestrator without attached session falls back to brief judge instead of being killed", async () => {
		const briefA = paramsSchema.parse(BRIEF);
		const briefB = paramsSchema.parse({ ...BRIEF, goal: "Also audit src/cache" });
		const refBooting = orchestrator({ id: "OrchBoot", parentId: "Main", hasSession: false, createdAt: Date.now() });
		const decision = await evaluateOrchestratorConflicts(
			stubExtensionContext({ agent: MAIN_AGENT }),
			{ asyncJobManager: new AsyncJobManager({}) },
			briefB,
			new Map([["OrchBoot", briefA]]),
			undefined,
			{
				registry: registryWith([refBooting]),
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
			const env = formatTypedMessageEnvelope(fact.message, false);
			expect(env).toContain('<swarm-message kind="fact" from="Main">');
			expect(env).toContain("<orchestrator-boundary>");
			expect(env).toContain("Source: curl output");
		}

		const checkIn = parseSwarmMessage({ to: "Orch", kind: "check_in", content: "RunnerSignals has been silent for 25m" });
		expect(checkIn.kind).toBe("ok");
		if (checkIn.kind === "ok" && checkIn.message.kind === "check_in") {
			const env = formatTypedMessageEnvelope(checkIn.message, false);
			expect(env).toContain('<swarm-message kind="check_in" from="Main">');
			expect(env).toContain("Check-in: RunnerSignals has been silent for 25m");
			expect(env).toContain("proc://");
			expect(env).toContain("agent://parent");
		}

		const wrapUp = parseSwarmMessage({ to: "Orch", kind: "wrap_up", content: "B1 is already confirmed FAIL; yield now" });
		expect(wrapUp.kind).toBe("ok");
		if (wrapUp.kind === "ok" && wrapUp.message.kind === "wrap_up") {
			const env = formatTypedMessageEnvelope(wrapUp.message, false);
			expect(env).toContain('<swarm-message kind="wrap_up" from="Main">');
			expect(env).toContain("Wrap-up: B1 is already confirmed FAIL; yield now");
			expect(env).toContain("write proc://<id>/kill");
		}
	});

	test("refuses finished orchestrators and cancels cleanly on stop", async () => {
		const aborted: string[] = [];
		const liveRef = orchestrator({ id: "OrchLive", parentId: "Main", status: "running", aborted });
		const idleRef = orchestrator({ id: "OrchDone", parentId: "Main", status: "idle" });
		const manager = withRunningJobs("OrchLive");
		manager.register("task", "OrchDone", async () => "done", { id: "OrchDone", agentId: "OrchDone", ownerId: "Main" });
		await manager.getJob("OrchDone")?.promise;
		const parentSession = sessions.create({ asyncJobManager: manager });
		const registry = registryWith([liveRef, idleRef]);
		registry.register({ id: "Main", displayName: "Main", kind: "main", session: parentSession });
		const ctx = stubExtensionContext({ agent: MAIN_AGENT });

		const sent: { to: string; message: string }[] = [];
		const briefs = new WeakMap<object, Map<string, Brief>>();
		const map = new Map<string, Brief>([["OrchLive", paramsSchema.parse(BRIEF)]]);
		briefs.set(parentSession, map);

		const previous = AgentRegistry.global();
		AgentRegistry.installGlobal(registry);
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

			const resCheckIn = await executeSwarmMessage(
				briefs,
				inFlight,
				"call-checkin",
				{ to: "OrchLive", kind: "check_in", content: "Check stragglers" },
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
			expect(resCheckIn.isError).not.toBe(true);
			expect(sent[1]?.message).toContain('<swarm-message kind="check_in" from="Main">');

			const resWrapUp = await executeSwarmMessage(
				briefs,
				inFlight,
				"call-wrapup",
				{ to: "OrchLive", kind: "wrap_up", content: "Yield verified results now" },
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
			expect(resWrapUp.isError).not.toBe(true);
			expect(sent[2]?.message).toContain('<swarm-message kind="wrap_up" from="Main">');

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
			expect(manager.getJob("OrchLive")?.status).toBe("cancelled");
			expect(aborted.length).toBe(1);
			expect(map.has("OrchLive")).toBe(false);
		} finally {
			AgentRegistry.installGlobal(previous);
		}
	});
});

describe("hard boundaries", () => {
	test("orchestrator cannot write repo files or call edit/ast_edit/delete, but may write local://, agent://, proc://", () => {
		const reg = registryWith([]);
		expect(checkOrchestratorToolCall("edit", { path: "src/a.ts" }, "Orch", reg).kind).toBe("block");
		expect(checkOrchestratorToolCall("ast_edit", { path: "src/a.ts" }, "Orch", reg).kind).toBe("block");
		expect(checkOrchestratorToolCall("delete", { path: "src/a.ts" }, "Orch", reg).kind).toBe("block");
		expect(checkOrchestratorToolCall("write", { path: "src/a.ts", content: "x" }, "Orch", reg).kind).toBe("block");
		expect(checkOrchestratorToolCall("write", { path: "/tmp/out.ts", content: "x" }, "Orch", reg).kind).toBe("block");
		expect(checkOrchestratorToolCall("write", { path: "local://report.md", content: "x" }, "Orch", reg).kind).toBe("allow");
		expect(checkOrchestratorToolCall("write", { path: "agent://Orch.Child", content: "x" }, "Orch", reg).kind).toBe("allow");
		expect(checkOrchestratorToolCall("write", { path: "proc://Orch.Child/kill", content: "" }, "Orch", reg).kind).toBe("allow");
	});

	test.each([
		["git status --porcelain 2>&1 | head -20"],
		["rg -n 'a > b' src | wc -l"],
		["git -C ../repo log --oneline -5 && git diff --stat"],
		["find . -name '*.ts' | xargs wc -l"],
		["gh pr view 12 --json body"],
		["for f in *.md; do wc -l $f; done"],
		["cat <<EOF\nbun test\nEOF"],
	])("orchestrator bash runs read-only inspection: %s", (command) => {
		expect(checkOrchestratorToolCall("bash", { command }, "Orch", registryWith([])).kind).toBe("allow");
	});

	test.each([
		["bun test", "`bun test`"],
		["cd sub && npm run lint", "`npm run lint`"],
		["timeout 60 cargo build", "`timeout 60 cargo build`"],
		["git commit -am wip", "`git commit -am wip`"],
		["git branch -D old", "`git branch -D old`"],
		["sed -i 's/a/b/' src/a.ts", "`sed -i 's/a/b/' src/a.ts`"],
		["echo x > src/a.ts", "redirection to `src/a.ts`"],
		["find . -name '*.log' | xargs rm", "`xargs rm`"],
		['echo "$(rm -rf build)"', "`rm -rf build`"],
		["gh pr merge 12 --squash", "`gh pr merge 12 --squash`"],
		["./scripts/check.sh", "`./scripts/check.sh`"],
	])("orchestrator bash refuses %s", (command, offender) => {
		const verdict = checkOrchestratorToolCall("bash", { command }, "Orch", registryWith([]));
		expect(verdict.kind).toBe("block");
		if (verdict.kind !== "block") return;
		expect(verdict.reason).toContain(offender);
		expect(verdict.reason).toContain("with `sh` in a `flow`");
	});

	test.each([
		["sleep 60", "`sleep 60`"],
		["while ! rg -q done out.log; do sleep 5; done", "`do sleep 5`"],
		["timeout 90 tail -f out.log", "`timeout 90 tail -f out.log`"],
		["gh run watch 12", "`gh run watch 12`"],
		["gh pr checks 12 --watch", "`gh pr checks 12 --watch`"],
	])("orchestrator bash does not wait: %s", (command, offender) => {
		const verdict = checkOrchestratorToolCall("bash", { command }, "Orch", registryWith([]));
		expect(verdict.kind).toBe("block");
		if (verdict.kind !== "block") return;
		expect(verdict.reason).toContain(offender);
		expect(verdict.reason).toContain("End your turn instead");
	});

	test("a command that both waits and changes files is refused for the change", () => {
		const verdict = checkOrchestratorToolCall("bash", { command: "sleep 5 && bun test" }, "Orch", registryWith([]));
		expect(verdict.kind === "block" ? verdict.reason : "").toContain("`bun test`");
	});

	test("orchestrator eval cells do not wait either", async () => {
		for (const input of [
			{ language: "py", code: "import time\ntime.sleep(30)" },
			{ language: "py", code: "!sleep 30" },
			{ language: "js", code: "await Bun.sleep(30000)" },
			{ language: "js", code: "await new Promise((done) => setTimeout(done, 30000))" },
			{ language: "js", code: "await sh`sleep 30`" },
		]) {
			const verdict = await checkOrchestratorEval(input);
			expect(verdict.kind === "block" ? verdict.reason : "").toContain("End your turn instead");
		}
	});

	test("orchestrator eval cells may compute and inspect but not run builds, tests or writes", async () => {
		const allowed = [
			{ language: "js", code: "const out = await sh`git status`;\nprint(JSON.parse(text).a, /x/.exec(s))" },
			{ language: "js", code: "await write('local://plan.md', plan)" },
			{ language: "js", code: "await tool.flow({ op: 'start', code: 'function flow() { return sh(\"bun test\"); }' })" },
			{ language: "js", code: "await tool.flow({ op: 'continue', path: 'local://flow.ts' })" },
			{ language: "py", code: "await tool.flow({'op': 'start', 'code': 'function flow() { return sh(\"bun test\"); }'})" },
			{ language: "py", code: "out = !git log -3\nprint(open('README.md').read()[:200])" },
		];
		for (const input of allowed) expect((await checkOrchestratorEval(input)).kind).toBe("allow");

		const refused: readonly (readonly [Record<string, string>, string])[] = [
			[{ language: "js", code: "await sh`bun test`" }, "`bun test`"],
			[{ language: "js", code: "await sh(command)" }, "not a plain string literal"],
			[{ language: "js", code: "await write('src/a.ts', text)" }, "write('src/a.ts', text)"],
			[{ language: "js", code: "import fs from 'node:fs';\nfs.writeFileSync('a.ts', 'x')" }, "fs.writeFileSync"],
			[{ language: "js", code: "Bun.spawn(['bun', 'run', 'build'])" }, "Bun.spawn"],
			[{ language: "py", code: "!bun run lint" }, "`bun run lint`"],
			[{ language: "py", code: "%%bash\ncargo test\n" }, "`cargo test`"],
			[{ language: "py", code: "import subprocess\nsubprocess.run(['make'])" }, "subprocess.run"],
			[{ language: "py", code: "from pathlib import Path\nPath('a.ts').write_text('x')" }, "write_text"],
			[{ language: "py", code: "open('a.ts', 'w').write('x')" }, "open('a.ts', 'w')"],
		];
		for (const [input, offender] of refused) {
			const verdict = await checkOrchestratorEval(input);
			expect(verdict.kind).toBe("block");
			if (verdict.kind === "block") expect(verdict.reason).toContain(offender);
		}
	});

	test("orchestrator eval allows completion() only with explicit literal low/mid roles or user-tagged m<N>", async () => {
		const allowed = [
			{ language: "py", code: 'completion("check", model="smol")' },
			{ language: "py", code: 'completion("check", model="@smol")' },
			{ language: "py", code: 'completion("check", model="@tiny")' },
			{ language: "py", code: 'completion("check", model="@task-free")' },
			{ language: "py", code: 'completion("check", model="@task-low")' },
			{ language: "py", code: 'completion("check", model="@task-mid")' },
			{ language: "py", code: 'completion("check", model="@task-low:low")' },
			{ language: "py", code: 'completion("check", model="@task-mid:medium")' },
			{ language: "py", code: 'completion("check", model="@smol:min")' },
			{ language: "py", code: 'completion("check", model="@tiny:off")' },
			{ language: "py", code: 'completion("check", model="@task-free:auto")' },
			{ language: "py", code: 'completion("check", model="@task-low:max")' },
			{ language: "py", code: 'completion("check", model="m1")' },
			{ language: "py", code: 'completion("check", system="s", model=("@task-low"), schema={"type": "object"})' },
			{ language: "py", code: '(completion)("check", model="@task-low")' },
			{ language: "py", code: '\uff43ompletion("check", model="@task-low")' },
			{ language: "py", code: '%time completion("check", model="@task-low")' },
			{ language: "py", code: '%%capture\ncompletion("check", model="@task-mid")' },
			{ language: "py", code: 'obj.completion("check", model="default")' },
			{ language: "py", code: 'await judge(state, {"ok": {"type": "bool"}})\nawait judge_batch(items)' },
			{ language: "js", code: 'await completion("check", { model: "smol" })' },
			{ language: "js", code: 'await completion("check", { model: "@smol" })' },
			{ language: "js", code: 'await completion("check", { model: "@tiny" })' },
			{ language: "js", code: 'await completion("check", { model: "@task-free" })' },
			{ language: "js", code: 'await completion("check", { model: "@task-low", schema })' },
			{ language: "js", code: 'await completion("check", { model: `@task-mid:low` })' },
			{ language: "js", code: 'await completion("check", { model: "m12" })' },
			{ language: "js", code: 'await globalThis.completion("check", { model: "@task-low" })' },
			{ language: "js", code: 'await (globalThis.completion)("check", { ...base, model: "@task-mid" })' },
			{ language: "js", code: 'await (completion)("check", { "model": "@task-low" as const })' },
			{ language: "js", code: 'await obj.completion("check", { model: "default" })' },
			{ language: "js", code: 'await judge(state, { ok: { type: "bool" } });\nawait judgeBatch(items);' },
		];
		for (const input of allowed) {
			expect(await checkOrchestratorEval(input)).toEqual({ kind: "allow" });
		}
	});

	test("orchestrator eval blocks colon-colliding @task:<tier> completion() models with actionable guidance", async () => {
		const collisions = [
			{ language: "py", code: 'completion("x", model="@task:low")', requested: "@task:low" },
			{ language: "py", code: 'completion("x", model="@task:LOW")', requested: "@task:LOW" },
			{ language: "py", code: 'completion("x", model="@task:mid")', requested: "@task:mid" },
			{ language: "py", code: 'completion("x", model="@task:high")', requested: "@task:high" },
			{ language: "py", code: 'completion("x", model="@task:free")', requested: "@task:free" },
			{ language: "py", code: 'completion("x", model="@task:readonly")', requested: "@task:readonly" },
			{ language: "py", code: '(completion)("x", model="@task:low")', requested: "@task:low" },
			{ language: "py", code: '\uff43ompletion("x", model="@task:low")', requested: "@task:low" },
			{ language: "js", code: 'await completion("x", { model: "@task:low" })', requested: "@task:low" },
			{ language: "js", code: 'await globalThis.completion("x", { model: "@task:mid" })', requested: "@task:mid" },
			{ language: "js", code: 'await (completion)("x", { model: "@task:readonly" })', requested: "@task:readonly" },
		];
		for (const item of collisions) {
			const verdict = await checkOrchestratorEval({ language: item.language, code: item.code });
			expect(verdict.kind).toBe("block");
			if (verdict.kind === "block") {
				expect(verdict.reason).toContain(item.requested);
				expect(verdict.reason).toContain("@task");
				expect(verdict.reason).toContain("thinking suffix");
				expect(verdict.reason).toContain("@task-low");
				expect(verdict.reason).toContain("@task-mid");
				expect(verdict.reason).toContain("@task-free");
				expect(verdict.reason).toContain("smol");
			}
		}
	});

	test("orchestrator eval blocks omitted, dynamic, and disallowed literal completion() models", async () => {
		const omitted = [
			{ language: "py", code: 'completion("x")' },
			{ language: "py", code: 'completion("x", system="sys")' },
			{ language: "py", code: 'completion("x", model=None)' },
			{ language: "py", code: '%time completion("x")' },
			{ language: "py", code: '%%capture\ncompletion("x")' },
			{ language: "js", code: 'await completion("x")' },
			{ language: "js", code: 'await completion("x", {})' },
			{ language: "js", code: 'await completion("x", { system: "sys" })' },
			{ language: "js", code: 'await completion("x", { model: undefined })' },
			{ language: "js", code: 'await globalThis["completion"]("x")' },
		];
		for (const input of omitted) {
			const verdict = await checkOrchestratorEval(input);
			expect(verdict.kind).toBe("block");
			if (verdict.kind === "block") {
				expect(verdict.reason).toContain("omitted `model`");
				expect(verdict.reason).toContain("@task-low");
				expect(verdict.reason).toContain("m<N>");
			}
		}

		const dynamic = [
			{ language: "py", code: "for mod in ['smol','default','@task:low']:\n    completion('x', model=mod)" },
			{ language: "py", code: "def rate(m, mod):\n    return completion(m, model=mod)" },
			{ language: "py", code: "completion('x', **kwargs)" },
			{ language: "py", code: "completion('x', model=f'@task-low')" },
			{ language: "py", code: "completion('x', model='@task-' + tier)" },
			{ language: "js", code: "await completion('x', { model })" },
			{ language: "js", code: "await completion('x', { model: mod })" },
			{ language: "js", code: "await completion('x', opts)" },
			{ language: "js", code: "await completion('x', { model: '@task-low', ...override })" },
			{ language: "js", code: ["await completion('x', { model: `@task-$", "{tier}` })"].join("") },
		];
		for (const input of dynamic) {
			const verdict = await checkOrchestratorEval(input);
			expect(verdict.kind).toBe("block");
			if (verdict.kind === "block") {
				expect(verdict.reason).toContain("dynamic `model`");
				expect(verdict.reason).toContain("@task-low");
				expect(verdict.reason).toContain("m<N>");
			}
		}

		const disallowed = [
			{ language: "py", code: 'completion("x", model="default")', model: "default" },
			{ language: "py", code: 'completion("x", model="@default")', model: "@default" },
			{ language: "py", code: 'completion("x", model="slow")', model: "slow" },
			{ language: "py", code: 'completion("x", model="@slow")', model: "@slow" },
			{ language: "py", code: 'completion("x", model="@task")', model: "@task" },
			{ language: "py", code: 'completion("x", model="@task-high")', model: "@task-high" },
			{ language: "py", code: 'completion("x", model="@plan")', model: "@plan" },
			{ language: "py", code: 'completion("x", model="@advisor")', model: "@advisor" },
			{ language: "py", code: 'completion("x", model="@task-low:bogus")', model: "@task-low:bogus" },
			{ language: "py", code: 'completion("x", model="@task-low,@task-mid")', model: "@task-low,@task-mid" },
			{ language: "js", code: 'await completion("x", { model: "default" })', model: "default" },
			{ language: "js", code: 'await completion("x", { model: "@task-high" })', model: "@task-high" },
			{ language: "js", code: 'await completion("x", { model: "anthropic/claude-opus-5-6" })', model: "anthropic/claude-opus-5-6" },
		];
		for (const item of disallowed) {
			const verdict = await checkOrchestratorEval({ language: item.language, code: item.code });
			expect(verdict.kind).toBe("block");
			if (verdict.kind === "block") {
				expect(verdict.reason).toContain(item.model);
				expect(verdict.reason).toContain("disallowed model");
				expect(verdict.reason).toContain("@task-low");
				expect(verdict.reason).toContain("m<N>");
			}
		}
	});

	test("swarm tool_call hook enforces completion() model gate only in swarm:orchestrator sessions", async () => {
		const loaded = await loadExtension(swarm);
		const orchestratorCtx = stubExtensionContext({
			agent: { kind: "sub", id: "Orch", name: "swarm:orchestrator", depth: 1, parentId: "Main" },
		});
		const mainCtx = stubExtensionContext({ agent: MAIN_AGENT });
		const workerCtx = stubExtensionContext({
			agent: { kind: "sub", id: "Orch.Worker", name: "task:mid", depth: 2, parentId: "Orch" },
		});

		const blocked = await loaded.toolCall(
			{ type: "tool_call", toolCallId: "ev-1", toolName: "eval", input: { language: "py", code: 'completion("x", model="@task:low")' } },
			orchestratorCtx,
		);
		expect(blocked?.block).toBe(true);
		expect(blocked?.reason).toContain("@task:low");

		const allowedOrch = await loaded.toolCall(
			{ type: "tool_call", toolCallId: "ev-2", toolName: "eval", input: { language: "py", code: 'completion("x", model="@task-low")' } },
			orchestratorCtx,
		);
		expect(allowedOrch).toBeUndefined();

		const swarmCommands = readFileSync(join(import.meta.dir, "..", "extensions", "swarm", "commands.ts"), "utf8");
		expect(swarmCommands).toContain("../_shared/eval-python.ts");
		expect(swarmCommands).not.toContain("../flow/");

		for (const ctx of [mainCtx, workerCtx]) {
			for (const input of [
				{ language: "py", code: 'completion("x")' },
				{ language: "py", code: 'completion("x", model="default")' },
				{ language: "js", code: 'await completion("x", { model: "@task-high" })' },
			]) {
				const outcome = await loaded.toolCall({ type: "tool_call", toolCallId: "ev-pass", toolName: "eval", input }, ctx);
				expect(outcome).toBeUndefined();
			}
		}
	});

	test("a fork of the orchestrator edits its leaf slice but cannot dispatch, while other forks keep dispatching", () => {
		const reg = registryWith([
			orchestrator({ id: "Orch", parentId: "Main" }),
			orchestrator({ id: "Worker", parentId: "Main", name: "task:mid" }),
		]);
		const fork = (parentId: string) => ({ agent: { id: `${parentId}.Leaf`, kind: "sub" as const, depth: 2, name: "fork:self", parentId } });
		for (const tool of ["task", "fork_task", "flow"]) {
			const verdict = evaluateToolCallBoundary(tool, {}, fork("Orch"), false, reg);
			expect(verdict.kind).toBe("block");
			if (verdict.kind === "block") expect(verdict.reason).toContain("cannot dispatch");
			expect(evaluateToolCallBoundary(tool, {}, fork("Worker"), false, reg).kind).toBe("allow");
		}
		for (const tool of ["edit", "ast_edit", "write", "bash"]) {
			expect(evaluateToolCallBoundary(tool, { path: "src/a.ts", command: "bun test" }, fork("Orch"), false, reg).kind).toBe("allow");
		}
	});

	test("orchestrator fork_task requires explicit from on every item so it cannot silently clone itself", () => {
		const reg = registryWith([]);
		const omitted = checkOrchestratorToolCall(
			"fork_task",
			{
				context: "review",
				tasks: [{ name: "SliceA", task: "check A" }, { name: "SliceB", from: "Orch.Scout", task: "check B" }, { task: "check C" }],
			},
			"Orch",
			reg,
		);
		expect(omitted.kind).toBe("block");
		if (omitted.kind === "block") {
			expect(omitted.reason).toContain("`SliceA`");
			expect(omitted.reason).toContain("`item 3`");
			expect(omitted.reason).not.toContain("`SliceB`");
			expect(omitted.reason).toContain('from: "self"');
			expect(omitted.reason).toContain("task:readonly");
		}

		const explicit = checkOrchestratorToolCall(
			"fork_task",
			{
				context: "work",
				tasks: [
					{ name: "SelfSlice", from: "self", task: "edit core" },
					{ name: "ChildSlice", from: "Orch.Worker", task: "continue worker" },
				],
			},
			"Orch",
			reg,
		);
		expect(explicit.kind).toBe("allow");
	});

	test("swarm:orchestrator prompt omits subagent_usage, avoids copying auto-injected tool rosters, and frames orchestration as observed-result probing into a flow", () => {
		const prompt = readFileSync(join(import.meta.dir, "..", "agents", "swarm-orchestrator.md"), "utf8");
		expect(prompt).not.toContain("subagent_usage");
		expect(prompt).not.toContain("estimate cost");
		expect(prompt).not.toContain("Cheap scout-fork pattern");
		for (const expected of [
			'from: "self"',
			"check_in",
			"observed results",
			"skill://omp-subagent-ng",
			"isolated: false",
			"isolated: true",
			"must not touch",
			"independent verifier",
			"/tmp",
		]) {
			expect(prompt).toContain(expected);
		}
	});

	test("orchestrator cannot submit terminal yield while children are running, but incremental yield is allowed", () => {
		const regWithRunning = registryWith([orchestrator({ id: "Orch.Worker1", parentId: "Orch", name: "task:mid", status: "running" })]);
		const regAllIdle = registryWith([orchestrator({ id: "Orch.Worker1", parentId: "Orch", name: "task:mid", status: "idle" })]);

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
		const reg = registryWith([
			orchestrator({ id: "NativePort", parentId: "Main", name: "swarm:orchestrator", status: "running" }),
			orchestrator({ id: "NativePort.Layout", parentId: "NativePort", name: "astra", status: "running" }),
		]);

		const gcBlock = checkMainSwarmWrite("write", { path: "agent://NativePort.Layout", content: "hi" }, "Main", reg);
		expect(gcBlock.kind).toBe("block");
		if (gcBlock.kind === "block") expect(gcBlock.reason).toContain("swarm_message");

		const orchBlock = checkMainSwarmWrite("write", { path: "agent://NativePort", content: "do it yourself" }, "Main", reg);
		expect(orchBlock.kind).toBe("block");
		if (orchBlock.kind === "block") expect(orchBlock.reason).toContain("swarm_message");

		expect(checkMainSwarmWrite("write", { path: "agent://NativePort/effort", content: "xhigh" }, "Main", reg).kind).toBe("allow");
		for (const path of ["agent://NativePort.Layout/model", "agent://NativePort.Layout/effort", "agent://NativePort.Layout?x=1"]) {
			const steer = checkMainSwarmWrite("write", { path, content: "task:high" }, "Main", reg);
			expect(steer.kind).toBe("block");
			if (steer.kind === "block") expect(steer.reason).toContain(path.slice("agent://".length).split("?")[0] ?? "");
		}
		expect(checkMainSwarmWrite("write", { path: "agent://Other.Child/model", content: "m" }, "Main", reg).kind).toBe("allow");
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
