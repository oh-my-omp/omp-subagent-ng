import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { ORCHESTRATOR_AGENT } from "../extensions/_shared/orchestrator.ts";
import { sessionArtifactsDir } from "../extensions/_shared/session-files.ts";
import { registerEvalGuard } from "../extensions/flow/eval-guard.ts";
import { registerFlow } from "../extensions/flow/index.ts";
import { Journal, newRun, passOf } from "../extensions/flow/journal.ts";
import type { KernelPorts } from "../extensions/flow/js-kernel.ts";
import { type Json, type Known, loadCode, PASS_TOOL } from "../extensions/flow/kernel.ts";
import { compileFlow } from "../extensions/flow/types.ts";
import swarm from "../extensions/swarm/index.ts";
import { stubExtensionContext } from "../omomp-shared/host-stub.ts";
import { hostSessions, loadExtension } from "./extension-harness.ts";

const scratch = mkdtempSync(join(tmpdir(), "cost-preflight-"));
const sessions = hostSessions();
let dirs = 0;

afterAll(() => {
	sessions.close();
	rmSync(scratch, { recursive: true, force: true });
});

afterEach(async () => {
	await sessions.disposeAll();
	AgentRegistry.resetGlobalForTests();
});

function workspace(pluginOverrides?: Record<string, unknown>): string {
	const dir = join(scratch, `ws-${++dirs}`);
	mkdirSync(dir, { recursive: true });
	if (pluginOverrides !== undefined) {
		const ompDir = join(dir, ".omp");
		mkdirSync(ompDir, { recursive: true });
		writeFileSync(join(ompDir, "plugin-overrides.json"), JSON.stringify({ settings: { "omp-subagent-ng": pluginOverrides } }));
	}
	return dir;
}

type PassTool = (args: { goal: Json; results: Readonly<Record<string, Known>> }) => unknown;
const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;

function inProcessKernel(): KernelPorts {
	const tools = new Map<string, PassTool>();
	return {
		load: async (source) => {
			const compiled = compileFlow(source);
			if (!compiled.ok) return compiled.problems.join("\n");
			await new AsyncFunction("tool", loadCode(compiled.code))((run: PassTool, { name }: { name: string }) => tools.set(name, run));
			return undefined;
		},
		pass: async (goal, results) => {
			const run = tools.get(PASS_TOOL);
			return run === undefined ? { kind: "lost" } : { kind: "passed", pass: passOf(run({ goal, results })) };
		},
	};
}

function setupSession(options: {
	readonly cwd: string;
	readonly agent?: {
		readonly kind: "main" | "sub";
		readonly id: string;
		readonly name: string;
		readonly depth: number;
		readonly parentId?: string;
	};
	readonly maxCost?: number;
}) {
	const identity = options.agent ?? { kind: "main" as const, id: "Main", name: "main", depth: 0 };
	const manager = SessionManager.create(options.cwd, join(scratch, `sessions-${++dirs}`));
	manager.appendSessionInit({ systemPrompt: ["System"], task: "Task", tools: ["eval", "flow", "task", "fork_task"] });
	const settings = Settings.isolated(options.maxCost === undefined ? {} : { "session.maxCost": options.maxCost });
	const jobs = new AsyncJobManager({});
	const session = sessions.create({
		agentId: identity.id,
		sessionManager: manager,
		asyncJobManager: jobs,
		settings,
	});
	AgentRegistry.global().register({
		id: identity.id,
		displayName: identity.name,
		kind: identity.kind,
		parentId: identity.parentId,
		status: "running",
		session,
	});
	const ctx = stubExtensionContext({
		agent: identity,
		cwd: options.cwd,
		sessionManager: manager,
	});
	return { session, manager, jobs, ctx };
}

describe("eval dry-run cost preflight: blocking high-cost nested loops before execution", () => {
	test("blocks Python and JS nested loop completion, judge, judge_batch, tool.task, tool.fork_task, tool.subagent_swarm and functions alias without mutating workspace files", async () => {
		const cwd = workspace();
		writeFileSync(join(cwd, "items.json"), JSON.stringify(Array.from({ length: 12 }, (_, i) => `item-${i}`)));
		const { ctx } = setupSession({ cwd });
		const loaded = await loadExtension(registerEvalGuard, { cwd });
		loaded.runtime.getActiveTools = () => ["read", "bash", "eval", "task", "fork_task", "flow"];

		const pyNestedCompletion = [
			"import json",
			"from pathlib import Path",
			'items = json.loads(Path("items.json").read_text())',
			'Path("py-leak.txt").write_text("mutated")',
			'open("py-leak2.txt", "w").write("mutated")',
			"for x in items:",
			"    for step in range(8):",
			'        completion(f"Review {x} #{step}", model="@task-low").wait()',
		].join("\n");

		const vPyComp = await loaded.toolCall(
			{ type: "tool_call", toolName: "eval", toolCallId: "e-py-comp", input: { language: "py", code: pyNestedCompletion } },
			ctx,
		);
		expect(vPyComp?.block).toBe(true);
		expect(vPyComp?.reason).toContain("dry-run cost preflight guard");
		expect(vPyComp?.reason).toContain("model requests 96 > limit 64");
		expect(vPyComp?.reason).toContain("completion() x 96");
		expect(existsSync(join(cwd, "py-leak.txt"))).toBe(false);
		expect(existsSync(join(cwd, "py-leak2.txt"))).toBe(false);

		const jsNestedTask = [
			'const fs = await import("node:fs");',
			'const items = JSON.parse(await read("items.json"));',
			'fs.writeFileSync("js-leak.txt", "mutated");',
			'await write("js-leak2.txt", "mutated");',
			"for (const x of items) {",
			"  for (let j = 0; j < 4; j++) {",
			'    await functions.task({ context: "batch", tasks: [{ agent: "task:low", task: x + ":" + String(j) }] });',
			"  }",
			"}",
		].join("\n");

		const vJsTask = await loaded.toolCall(
			{ type: "tool_call", toolName: "eval", toolCallId: "e-js-task", input: { language: "js", code: jsNestedTask } },
			ctx,
		);
		expect(vJsTask?.block).toBe(true);
		expect(vJsTask?.reason).toContain("subagent dispatches 48 > limit 32");
		expect(vJsTask?.reason).toContain('tool.task("task:low") x 48');
		expect(existsSync(join(cwd, "js-leak.txt"))).toBe(false);
		expect(existsSync(join(cwd, "js-leak2.txt"))).toBe(false);

		const pyJudgeBatch = [
			"states = [f'state-{i}' for i in range(90)]",
			'batch = judge_batch(states, {"ok": {"type": "bool", "instructions": "valid?"}})',
			"await batch.drain()",
		].join("\n");
		const vPyBatch = await loaded.toolCall(
			{ type: "tool_call", toolName: "eval", toolCallId: "e-py-batch", input: { language: "py", code: pyJudgeBatch } },
			ctx,
		);
		expect(vPyBatch?.block).toBe(true);
		expect(vPyBatch?.reason).toContain("model requests 90 > limit 64");
		expect(vPyBatch?.reason).toContain("judge/judge_batch() x 90");

		const pyForkAndSwarm = [
			"for i in range(20):",
			'    await tool.fork_task({"context": "fork", "tasks": [{"task": f"a-{i}"}, {"task": f"b-{i}"}]})',
			'await tool.subagent_swarm({"goal": "g"})',
		].join("\n");
		const vPyFork = await loaded.toolCall(
			{ type: "tool_call", toolName: "eval", toolCallId: "e-py-fork", input: { language: "py", code: pyForkAndSwarm } },
			ctx,
		);
		expect(vPyFork?.block).toBe(true);
		expect(vPyFork?.reason).toContain("subagent dispatches 41 > limit 32");
	});

	test("blocks %load scripts, unbounded while loops via short-circuit cap, nested tool.flow(start), and tight session.maxCost across main, orchestrator and child subagents", async () => {
		const cwd = workspace();
		writeFileSync(
			join(cwd, "burn.py"),
			"for a in range(10):\n    for b in range(10):\n        completion(f'{a}-{b}', model='@task-low')\n",
		);
		const loaded = await loadExtension(registerEvalGuard, { cwd });
		loaded.runtime.getActiveTools = () => ["read", "eval", "subagent_swarm"];

		const orch = setupSession({
			cwd,
			agent: { kind: "sub", id: "Orch1", name: ORCHESTRATOR_AGENT, depth: 1, parentId: "Main" },
		});
		const vLoad = await loaded.toolCall(
			{ type: "tool_call", toolName: "eval", toolCallId: "e-load", input: { language: "py", code: "%load burn.py" } },
			orch.ctx,
		);
		expect(vLoad?.block).toBe(true);
		expect(vLoad?.reason).toContain("model requests 100 > limit 64");

		const child = setupSession({
			cwd,
			agent: { kind: "sub", id: "Child1", name: "task:mid", depth: 1, parentId: "Main" },
		});
		const infiniteJs = 'while (true) { try { completion("infinite", { model: "smol" }); } catch {} }';
		const vInf = await loaded.toolCall(
			{ type: "tool_call", toolName: "eval", toolCallId: "e-inf", input: { language: "js", code: infiniteJs } },
			child.ctx,
		);
		expect(vInf?.block).toBe(true);
		expect(vInf?.reason).toContain(">=");

		const nestedFlowEval = [
			'const flowCode = `function flow() { const w = agent("task:low", "work", { model: "@task-low" }); for (let i = 0; i < 40; i++) w(String(i)); return "ok"; }`;',
			'await tool.flow({ op: "start", code: flowCode });',
		].join("\n");
		const vNestedFlow = await loaded.toolCall(
			{ type: "tool_call", toolName: "eval", toolCallId: "e-nflow", input: { language: "js", code: nestedFlowEval } },
			child.ctx,
		);
		expect(vNestedFlow?.block).toBe(true);
		expect(vNestedFlow?.reason).toContain("subagent dispatches 40 > limit 32");

		const cappedMain = setupSession({ cwd, maxCost: 0.05 });
		cappedMain.session.costGate.record(0.04);
		const heavyMid = 'for (let i = 0; i < 5; i++) { await tool.task({ tasks: [{ agent: "task:high", task: "deep refactor" }] }); }';
		const vSessionCap = await loaded.toolCall(
			{ type: "tool_call", toolName: "eval", toolCallId: "e-cap", input: { language: "js", code: heavyMid } },
			cappedMain.ctx,
		);
		expect(vSessionCap?.block).toBe(true);
		expect(vSessionCap?.reason).toContain("`session.maxCost`");

		const turnBudgetMain = setupSession({ cwd });
		const origGetToolTurn = turnBudgetMain.session.getToolByName.bind(turnBudgetMain.session);
		turnBudgetMain.session.getToolByName = ((name: string) =>
			name === "eval"
				? ({ session: { getTurnBudget: () => ({ total: 5_000, spent: 4_500, hard: true }) } } as unknown as ReturnType<
						typeof origGetToolTurn
					>)
				: origGetToolTurn(name)) as typeof turnBudgetMain.session.getToolByName;
		const vTurnCap = await loaded.toolCall(
			{
				type: "tool_call",
				toolName: "eval",
				toolCallId: "e-turn-cap",
				input: { language: "py", code: "for i in range(3):\n    completion('hello', model='@task-low')" },
			},
			turnBudgetMain.ctx,
		);
		expect(vTurnCap?.block).toBe(true);
		expect(vTurnCap?.reason).toContain("`turn_budget`");

		const goalBudgetMain = setupSession({ cwd });
		const origGetToolGoal = goalBudgetMain.session.getToolByName.bind(goalBudgetMain.session);
		goalBudgetMain.session.getToolByName = ((name: string) =>
			name === "eval"
				? ({
						session: {
							getGoalModeState: () => ({ enabled: true, goal: { tokenBudget: 5_000, tokensUsed: 4_600 } }),
						},
					} as unknown as ReturnType<typeof origGetToolGoal>)
				: origGetToolGoal(name)) as typeof goalBudgetMain.session.getToolByName;
		const vGoalCap = await loaded.toolCall(
			{
				type: "tool_call",
				toolName: "eval",
				toolCallId: "e-goal-cap",
				input: { language: "py", code: "for i in range(3):\n    completion('hello', model='@task-low')" },
			},
			goalBudgetMain.ctx,
		);
		expect(vGoalCap?.block).toBe(true);
		expect(vGoalCap?.reason).toContain("`goal_budget`");
	});
});

describe("eval dry-run cost preflight: allowing bounded low-cost cells", () => {
	test("allows small bounded completion, judge, judge_batch, single tool.task and zero-cost tool.flow(status|stop) without touching files", async () => {
		const cwd = workspace();
		const { ctx } = setupSession({ cwd });
		const loaded = await loadExtension(registerEvalGuard, { cwd });
		loaded.runtime.getActiveTools = () => ["read", "bash", "eval", "task", "fork_task", "flow"];

		const pySmall = [
			"from pathlib import Path",
			'Path("no-write.txt").write_text("dry")',
			"hs = [completion(f'check {i}', model='@task-low') for i in range(4)]",
			"wait(hs)",
			'await judge("snippet", {"clean": {"type": "bool", "instructions": "clean?"}})',
			'b = judge_batch(["s1", "s2"], {"clean": {"type": "bool", "instructions": "clean?"}})',
			"await b.drain()",
			'await tool.task({"context": "one", "tasks": [{"agent": "task:low", "task": "slice"}]})',
			'await tool.flow({"op": "status"})',
			'await tool.flow({"op": "stop"})',
		].join("\n");

		const verdict = await loaded.toolCall(
			{ type: "tool_call", toolName: "eval", toolCallId: "e-ok-py", input: { language: "py", code: pySmall } },
			ctx,
		);
		expect(verdict).toBeUndefined();
		expect(existsSync(join(cwd, "no-write.txt"))).toBe(false);

		const jsSmall = [
			'const hs = [0, 1, 2].map((i) => completion("item " + String(i), { model: "smol" }));',
			"await wait(hs);",
			'await tool.flow({ op: "status" });',
		].join("\n");
		const jsVerdict = await loaded.toolCall(
			{ type: "tool_call", toolName: "eval", toolCallId: "e-ok-js", input: { language: "js", code: jsSmall } },
			ctx,
		);
		expect(jsVerdict).toBeUndefined();
	});
});

describe("flow dry-run cost preflight: start and continue admission", () => {
	test("refuses start when nested loops or maps exceed subagent/cost limits before creating a run directory or job, and allows bounded start", async () => {
		const cwd = workspace();
		const { manager, jobs, ctx } = setupSession({ cwd });
		const loaded = await loadExtension((pi) => registerFlow(pi, inProcessKernel), { cwd });
		const flowTool = loaded.tool("flow");

		const expensiveFlow = [
			"type Out = { summary: string; tags: string[] };",
			"function flow(goal: string[]) {",
			'  const inspect = agent<(item: string) => Out>("flow:scout", "Inspect item", { model: "@task-low" });',
			"  return goal.map((g) => {",
			"    const found: Out[] = [];",
			"    for (let j = 0; j < 10; j++) {",
			'      const r = inspect(g + ":" + String(j));',
			'      if (!("error" in r)) found.push(r);',
			"    }",
			"    return found;",
			"  });",
			"}",
		].join("\n");

		const refused = await flowTool.execute(
			"f-refuse",
			{ op: "start", code: expensiveFlow, goal: ["a", "b", "c", "d", "e"] },
			undefined,
			undefined,
			ctx,
		);
		expect(refused.isError).toBe(true);
		const refusedText = refused.content.flatMap((c) => (c.type === "text" ? [c.text] : [])).join("\n");
		expect(refusedText).toContain("refused: flow cost preflight blocked execution before spawning subagents");
		expect(refusedText).toContain("subagent dispatches 50 > limit 32");
		expect(jobs.getAllJobs()).toHaveLength(0);
		const sessionFile = manager.getSessionFile();
		expect(sessionFile).toBeDefined();
		expect(existsSync(join(sessionArtifactsDir(sessionFile ?? ""), "flow-1"))).toBe(false);

		const boundedFlow = 'function flow() { return sh("true"); }';
		const started = await flowTool.execute("f-ok", { op: "start", code: boundedFlow }, undefined, undefined, ctx);
		expect(started.isError).not.toBe(true);
		await Promise.all(jobs.getAllJobs().map((j) => j.promise));
	});

	test("continue skips already-settled journal calls when computing incremental cost and refuses only when newly added calls exceed limits", async () => {
		const cwd = workspace({ "preflight.maxSubagents": 4 });
		const { manager, jobs, ctx } = setupSession({ cwd });
		const sessionFile = manager.getSessionFile();
		if (!sessionFile) throw new Error("expected persisted session file");
		const artifactsDir = sessionArtifactsDir(sessionFile);

		const baseCode = [
			"function flow() {",
			'  const w = agent("task:low", "step", { model: "@task-low" });',
			"  const out: string[] = [];",
			"  for (let i = 0; i < 3; i++) {",
			'    const r = w("old-" + String(i));',
			'    if (typeof r === "string") out.push(r);',
			"  }",
			"  return out;",
			"}",
		].join("\n");

		const journal = Journal.begin(newRun(artifactsDir), baseCode, null);
		for (let i = 0; i < 3; i++) {
			const call = {
				kind: "agent" as const,
				role: "task:low",
				task: "step",
				model: "@task-low",
				prepare: null,
				inputs: [`old-${i}`],
				types: null,
			};
			const same = `:${Bun.hash(JSON.stringify(call)).toString(36)}`;
			const key = `${same}#1`;
			journal.add({ kind: "called", n: i + 1, key, call });
			journal.add({ kind: "settled", n: i + 1, known: { kind: "value", value: `done-${i}` } });
		}
		journal.add({ kind: "done", value: ["done-0", "done-1", "done-2"] });

		const loaded = await loadExtension((pi) => registerFlow(pi, inProcessKernel), { cwd });
		const flowTool = loaded.tool("flow");

		const tooManyNewCode = [
			"function flow() {",
			'  const w = agent("task:low", "step", { model: "@task-low" });',
			"  const out: string[] = [];",
			"  for (let i = 0; i < 3; i++) {",
			'    const r = w("old-" + String(i));',
			'    if (typeof r === "string") out.push(r);',
			"  }",
			"  for (let j = 0; j < 5; j++) {",
			'    const r = w("new-" + String(j));',
			'    if (typeof r === "string") out.push(r);',
			"  }",
			"  return out;",
			"}",
		].join("\n");

		const refused = await flowTool.execute("f-cont-bad", { op: "continue", code: tooManyNewCode }, undefined, undefined, ctx);
		expect(refused.isError).toBe(true);
		const refusedText = refused.content.flatMap((c) => (c.type === "text" ? [c.text] : [])).join("\n");
		expect(refusedText).toContain("subagent dispatches 5 > limit 4");
		expect(jobs.getAllJobs()).toHaveLength(0);

		const incrementalOkCode = [
			"function flow() {",
			'  const w = agent("task:low", "step", { model: "@task-low" });',
			"  const out: string[] = [];",
			"  for (let i = 0; i < 3; i++) {",
			'    const r = w("old-" + String(i));',
			'    if (typeof r === "string") out.push(r);',
			"  }",
			'  sh("true");',
			"  return out;",
			"}",
		].join("\n");

		const accepted = await flowTool.execute("f-cont-ok", { op: "continue", code: incrementalOkCode }, undefined, undefined, ctx);
		expect(accepted.isError).not.toBe(true);
		await Promise.all(jobs.getAllJobs().map((j) => j.promise));
	});
});

describe("preflight.* settings and preserved existing guardrails", () => {
	test("custom preflight.maxModelCalls, preflight.maxSubagents, preflight.maxTokens and preflight.maxCostUsd thresholds take effect immediately", async () => {
		const tightDir = workspace({
			"preflight.maxModelCalls": 3,
			"preflight.maxSubagents": 2,
			"preflight.maxTokens": 4_000,
			"preflight.maxCostUsd": 0.001,
		});
		const tight = setupSession({ cwd: tightDir });
		const tightGuard = await loadExtension(registerEvalGuard, { cwd: tightDir });
		tightGuard.runtime.getActiveTools = () => ["read", "eval", "flow"];

		const fourCalls = "for i in range(4):\n    completion(f'q-{i}', model='@task-low')";
		const blockedTight = await tightGuard.toolCall(
			{ type: "tool_call", toolName: "eval", toolCallId: "e-tight", input: { language: "py", code: fourCalls } },
			tight.ctx,
		);
		expect(blockedTight?.block).toBe(true);
		expect(blockedTight?.reason).toContain("limit 3 (`preflight.maxModelCalls`)");

		const looseDir = workspace({
			"preflight.maxModelCalls": 120,
			"preflight.maxSubagents": 80,
			"preflight.maxTokens": 5_000_000,
			"preflight.maxCostUsd": 50,
		});
		const loose = setupSession({ cwd: looseDir });
		const looseGuard = await loadExtension(registerEvalGuard, { cwd: looseDir });
		looseGuard.runtime.getActiveTools = () => ["read", "eval", "flow"];

		const eightyCalls = "for i in range(80):\n    completion(f'q-{i}', model='@task-low')";
		const allowedLoose = await looseGuard.toolCall(
			{ type: "tool_call", toolName: "eval", toolCallId: "e-loose", input: { language: "py", code: eightyCalls } },
			loose.ctx,
		);
		expect(allowedLoose).toBeUndefined();
	});

	test("preserves plain eval cells, agent()/workpool() refusal text, swarm:orchestrator completion model gate, and flow status/stop", async () => {
		const cwd = workspace();
		const orch = setupSession({
			cwd,
			agent: { kind: "sub", id: "OrchPreserved", name: ORCHESTRATOR_AGENT, depth: 1, parentId: "Main" },
		});
		const flowExt = await loadExtension((pi) => registerFlow(pi, inProcessKernel), { cwd });
		flowExt.runtime.getActiveTools = () => ["read", "eval", "flow", "task"];
		const swarmExt = await loadExtension(swarm, { cwd });

		const runBothHooks = async (code: string, language: "py" | "js" = "py") => {
			const event = { type: "tool_call" as const, toolName: "eval", toolCallId: "e-both", input: { language, code } };
			const first = await flowExt.toolCall(event, orch.ctx);
			if (first?.block) return first;
			return swarmExt.toolCall(event, orch.ctx);
		};

		expect(await runBothHooks("xs = [i * i for i in range(50)]\nprint(sum(xs))")).toBeUndefined();

		const agentRefusal = await runBothHooks('agent("do slice")');
		expect(agentRefusal?.block).toBe(true);
		expect(agentRefusal?.reason).toContain("`agent()` from the eval prelude");
		expect(agentRefusal?.reason).toContain("help://flow/file");

		const badModel = await runBothHooks('completion("one shot", model="@task:low")');
		expect(badModel?.block).toBe(true);
		expect(badModel?.reason).toContain("swarm:orchestrator blocked `eval`");
		expect(badModel?.reason).toContain("@task:low");

		const legalModelFlood = "for i in range(100):\n    completion(f'item {i}', model='@task-low')";
		const floodBlocked = await runBothHooks(legalModelFlood);
		expect(floodBlocked?.block).toBe(true);
		expect(floodBlocked?.reason).toContain("dry-run cost preflight guard");

		const statusRes = await flowExt.tool("flow").execute("f-st", { op: "status" }, undefined, undefined, orch.ctx);
		expect(statusRes.isError).not.toBe(true);
	});
});
