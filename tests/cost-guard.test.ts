import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import { getSupportedEfforts } from "@oh-my-pi/pi-catalog";
import { type ExtensionContext, Settings, type ToolResultEvent } from "@oh-my-pi/pi-coding-agent";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { JsRuntime, type RuntimeHooks } from "@oh-my-pi/pi-coding-agent/eval/js/shared/runtime";
import type { EvalPreludeDefinition } from "@oh-my-pi/pi-coding-agent/eval/preludes";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSessionHandle } from "@oh-my-pi/pi-coding-agent/session/agent-session-handle";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { completionPrelude } from "../extensions/_shared/completion-prelude.ts";
import type { DispatchAsk } from "../extensions/_shared/dispatch-gates.ts";
import { parkedFilePath } from "../extensions/_shared/fork-replica.ts";
import { installCostGuard } from "../extensions/cost-guard/index.ts";
import { registerFlow } from "../extensions/flow/index.ts";
import { stubExtensionContext } from "../omomp-shared/host-stub.ts";
import { hostSessions, loadExtension, MAIN_AGENT } from "./extension-harness.ts";
import { inProcessKernel } from "./flow-kernel.ts";

const root = mkdtempSync(join(tmpdir(), "osm-cost-guard-"));
const sessions = hostSessions();
const reasoner = sessions.modelRegistry
	.getAll()
	.find(
		(model) =>
			model.provider === "anthropic" && ["low", "max"].every((level) => getSupportedEfforts(model).some((effort) => effort === level)),
	);
if (reasoner === undefined) throw new Error("the catalog has no Anthropic model with the low and max levels");
const MODEL = `${reasoner.provider}/${reasoner.id}`;
sessions.modelRegistry.getAvailable = () => [reasoner];
afterAll(() => {
	sessions.close();
	rmSync(root, { recursive: true, force: true });
});
afterEach(async () => {
	AgentRegistry.resetGlobalForTests();
	await sessions.disposeAll();
});

type EvalSession = Pick<ToolSession, "settings" | "getEvalPreludes" | "getTurnBudget" | "getGoalModeState">;

const allA: DispatchAsk = () => async (_system, prompt) => ({
	kind: "text",
	text: prompt
		.split("\n")
		.map((_line, index) => `${index + 1}: A`)
		.join("\n"),
});

let projects = 0;

function project(budget: unknown): string {
	const cwd = join(root, `project-${++projects}`);
	mkdirSync(join(cwd, ".omp", "agents"), { recursive: true });
	writeFileSync(
		join(cwd, ".omp", "agents", "cost-low.md"),
		"---\nname: cost-low\ndescription: Thinks little\nthinkingLevel: low\n---\nAnswer.\n",
	);
	if (budget !== undefined) {
		const overrides = { settings: { "omp-subagent-ng": { "preflight.budget": budget } } };
		writeFileSync(join(cwd, ".omp", "plugin-overrides.json"), JSON.stringify(overrides));
	}
	return cwd;
}

async function setup(
	options: { readonly budget?: unknown; readonly host?: Partial<EvalSession>; readonly roles?: Record<string, string> } = {},
) {
	const cwd = project(options.budget);
	const settings = Settings.isolated({ ...(options.roles ? { modelRoles: options.roles } : {}), "task.enableEffort": true });
	const evalSession: EvalSession = { settings, getEvalPreludes: () => [], ...options.host };
	const evalTool = { name: "eval", session: evalSession } as unknown as AgentTool;
	const manager = SessionManager.inMemory(cwd);
	const session = sessions.create({ agentId: "Main", settings, sessionManager: manager, toolRegistry: new Map([["eval", evalTool]]) });
	AgentRegistry.global().register({ id: "Main", displayName: "main", kind: "main", status: "running", session });
	const shown: string[] = [];
	const ui = { notify: (message: string) => shown.push(message) } as unknown as ExtensionContext["ui"];
	const ctx = stubExtensionContext({ agent: MAIN_AGENT, cwd, sessionManager: manager, model: undefined, hasUI: true, ui });
	const loaded = await loadExtension((pi) => installCostGuard(pi, allA), { cwd });
	let calls = 0;
	return {
		evalSession,
		shown,
		result: async (toolCallId: string, outcome: { readonly isError?: boolean; readonly details?: unknown } = {}) => {
			const event = { type: "tool_result", toolName: "eval", toolCallId, input: {}, content: [], isError: false, details: undefined };
			return JSON.stringify(await loaded.emit({ ...event, ...outcome } as ToolResultEvent, ctx));
		},
		cell: (toolCallId: string) =>
			loaded.toolCall({ type: "tool_call", toolName: "eval", toolCallId, input: { language: "py", code: "" } }, ctx),
		call: (toolName: string, input: Record<string, unknown>, parentToolCallId?: string) =>
			loaded.toolCall({ type: "tool_call", toolName, toolCallId: `call-${++calls}`, input, parentToolCallId }, ctx),
	};
}

const items = (count: number) => ({
	context: "",
	tasks: Array.from({ length: count }, (_, index) => ({ agent: "nobody", task: `Do ${index}` })),
});

function preludeOf(session: EvalSession): EvalPreludeDefinition {
	const [definition, ...others] = session.getEvalPreludes?.() ?? [];
	if (definition === undefined || others.length > 0) throw new Error("expected exactly the guard's prelude");
	return definition;
}

describe("cost guard", () => {
	test("each eval cell adds up its own task, fork_task and subagent_swarm calls, and refuses the one that goes over", async () => {
		const { cell, call } = await setup({ budget: 130_000 });
		await cell("one");
		await cell("two");
		expect(await call("task", items(1), "one")).toBeUndefined();
		expect(await call("fork_task", items(1), "one")).toBeUndefined();
		const refused = await call("subagent_swarm", { goal: "x" }, "one");
		expect(refused?.block).toBe(true);
		expect(refused?.reason).toContain("tool.subagent_swarm()");
		expect(await call("task", items(1), "two")).toBeUndefined();
	});

	test("every item of one batch counts, and the whole batch is refused together", async () => {
		const { cell, call } = await setup({ budget: 130_000 });
		await cell("one");
		expect((await call("task", items(3), "one"))?.reason).toContain('3 × tool.task("nobody"): effort high, complexity A');
		expect(await call("task", items(2), "one")).toBeUndefined();
	});

	test("a subagent costs what its own agent's effort says", async () => {
		const { cell, call } = await setup({ budget: 1 });
		await cell("one");
		const reason = async (agent: string) => (await call("task", { context: "", tasks: [{ agent, task: "Do it.." }] }, "one"))?.reason;
		expect(await reason("cost-low")).toContain("effort low, complexity C at the lowest, ~3,002 tokens");
		expect(await reason("nobody")).toContain("effort high, complexity C at the lowest, ~6,002 tokens");
	});

	test("a level in the item's model outranks its effort, and null fields count as left out", async () => {
		const { cell, call } = await setup({ budget: 1 });
		await cell("one");
		const reason = async (fields: Record<string, unknown>) =>
			(await call("task", { context: null, tasks: [{ agent: "nobody", task: "x", ...fields }] }, "one"))?.reason;
		expect(await reason({ model: `${MODEL}:low`, effort: "hi" })).toContain("effort low");
		expect(await reason({ model: MODEL, effort: "hi" })).toContain("effort max");
		expect(await reason({ model: null, effort: null, solutionSpace: null })).toContain("effort high");
		const nulls = { context: "", tasks: Array.from({ length: 3 }, () => ({ agent: "nobody", task: "x", model: null })) };
		expect((await call("task", nulls, "one"))?.reason).toContain("3 × tool.task");
	});

	test("a fork costs what its source's level says", async () => {
		const { cell, call } = await setup({ budget: 1 });
		const other = { model: undefined, thinkingLevel: "xhigh" } as unknown as AgentSessionHandle;
		AgentRegistry.global().register({
			id: "Other",
			displayName: "other",
			kind: "sub",
			parentId: "Main",
			status: "running",
			session: other,
		});
		await cell("one");
		const reason = async (fields: Record<string, unknown>) =>
			(await call("fork_task", { context: "", tasks: [{ task: "x", ...fields }] }, "one"))?.reason;
		expect(await reason({ from: "Other" })).toContain("tool.fork_task(): effort xhigh");
		expect(await reason({})).toContain("tool.fork_task(): effort high");

		const parkedFile = join(root, "sessions", "parked.jsonl");
		mkdirSync(dirname(parkedFilePath(parkedFile)), { recursive: true });
		writeFileSync(parkedFilePath(parkedFile), JSON.stringify({ request: { model: { provider: "p", id: "m" } }, thinkingLevel: "low" }));
		AgentRegistry.global().register({
			id: "Parked",
			displayName: "parked",
			kind: "sub",
			parentId: "Main",
			status: "parked",
			session: null,
			sessionFile: parkedFile,
		});
		expect(await reason({ from: "parked" })).toContain("tool.fork_task(): effort low");
	});

	test("calls outside a cell, and other tools in a cell, are not counted", async () => {
		const { cell, call } = await setup({ budget: 1 });
		await cell("one");
		expect(await call("task", items(400))).toBeUndefined();
		expect(await call("task", items(400), "a bash call")).toBeUndefined();
		expect(await call("read", { path: "x" }, "one")).toBeUndefined();
	});

	test("the default limit lets 16 high-effort A calls through", async () => {
		const { cell, call } = await setup();
		await cell("one");
		expect(await call("task", items(16), "one")).toBeUndefined();
		expect((await call("task", items(1), "one"))?.reason).toContain("`preflight.budget` allows 1,000,000");
	});

	test("a hard turn budget or a goal budget with less left is the limit; a soft turn budget is not", async () => {
		const turn = (hard: boolean) => ({ getTurnBudget: () => ({ total: 100_000, spent: 50_000, hard }) });
		const hard = await setup({ host: turn(true) });
		await hard.cell("one");
		expect((await hard.call("task", items(1), "one"))?.reason).toContain("turn's token budget allows 50,000");
		const soft = await setup({ host: turn(false) });
		await soft.cell("one");
		expect(await soft.call("task", items(1), "one")).toBeUndefined();
		const goal = { enabled: true, goal: { tokenBudget: 70_000, tokensUsed: 60_000 } } as unknown as ReturnType<
			NonNullable<ToolSession["getGoalModeState"]>
		>;
		const aimed = await setup({ host: { getGoalModeState: () => goal } });
		await aimed.cell("one");
		expect((await aimed.call("task", items(1), "one"))?.reason).toContain("goal's token budget allows 10,000");
	});

	test("a setting that is no positive number refuses the call and names the setting", async () => {
		const { cell, call } = await setup({ budget: "lots" });
		await cell("one");
		expect((await call("task", items(1), "one"))?.reason).toContain("`preflight.budget` must be a positive number");
	});

	test("completion() shares its cell's total, and one prelude stays installed however many cells run", async () => {
		const { cell, call, evalSession } = await setup({ budget: 101_000 });
		await cell("one");
		await cell("two");
		const { invoke } = preludeOf(evalSession);
		const complete = (parentToolCallId: string, parameters: unknown) =>
			invoke?.(parameters, { session: evalSession as ToolSession, toolCallId: "p", parentToolCallId });
		expect(await call("task", items(1), "one")).toBeUndefined();
		expect(await complete("one", { prompt: "x", model: "default" })).toBeDefined();
		await expect(complete("one", { prompt: "x", model: "slow" })).rejects.toThrow("completion(): effort high, complexity A");
		expect(await complete("two", { prompt: "x", model: "slow" })).toBeDefined();
		expect(await complete("two", { prompt: 7 })).toBeDefined();
		await expect(complete("two", { prompt: "x", model: "slow", system: null, schema: null })).rejects.toThrow("over the limit of 1");
	});

	test("completion() at a tier that sends no effort costs the same whatever level its role carries", async () => {
		const { cell, evalSession } = await setup({
			budget: 1,
			roles: { default: `${MODEL}:max`, smol: `${MODEL}:low`, slow: `${MODEL}:max` },
		});
		await cell("one");
		const { invoke } = preludeOf(evalSession);
		for (const model of ["default", "smol", "@smol"]) {
			const run = invoke?.({ prompt: "x", model }, { session: evalSession as ToolSession, toolCallId: "p", parentToolCallId: "one" });
			await expect(run).rejects.toThrow("effort medium");
		}
		const slow = invoke?.(
			{ prompt: "x", model: "slow" },
			{ session: evalSession as ToolSession, toolCallId: "p", parentToolCallId: "one" },
		);
		await expect(slow).rejects.toThrow("effort max");
	});
});

describe("a host that does not load the check into eval cells", () => {
	const FAULT = "does not load the call cost check into `eval` cells";

	test("without getEvalPreludes, the user is told before the cell runs and the model with its result, once", async () => {
		const { cell, call, result, shown } = await setup({ budget: 1, host: { getEvalPreludes: undefined } });
		expect(await cell("one")).toBeUndefined();
		expect(shown).toHaveLength(1);
		expect(await result("one", { isError: true })).toContain(FAULT);
		await cell("two");
		expect(await result("two")).not.toContain(FAULT);
		expect(shown).toHaveLength(1);
		expect((await call("task", items(1), "two"))?.block).toBe(true);
	});

	test("with getEvalPreludes never read, the first cell that ran to its end reports it", async () => {
		const { cell, result, shown } = await setup();
		await cell("failed");
		expect(await result("failed", { isError: true })).not.toContain(FAULT);
		await cell("backgrounded");
		expect(await result("backgrounded", { details: { async: { state: "running" } } })).not.toContain(FAULT);
		expect(shown).toEqual([]);
		await cell("done");
		expect(await result("done")).toContain(FAULT);
		expect(shown).toHaveLength(1);
	});

	test("a host that loads the check in either language reports nothing", async () => {
		for (const language of ["python", "javascript"] as const) {
			const { cell, result, shown, evalSession } = await setup();
			await cell("one");
			expect(preludeOf(evalSession)[language]).not.toBe("");
			expect(await result("one")).not.toContain(FAULT);
			expect(shown).toEqual([]);
		}
	});
});

describe("flow", () => {
	test("a round over the limit ends the flow with the reason, and no agent() call of it was started", async () => {
		const manager = SessionManager.create(project(20_000), join(root, "sessions"));
		const jobs = new AsyncJobManager({});
		const session = sessions.create({ agentId: "Main", sessionManager: manager, asyncJobManager: jobs });
		AgentRegistry.global().register({ id: "Main", displayName: "main", kind: "main", status: "running", session });
		const ctx = stubExtensionContext({ agent: MAIN_AGENT, cwd: manager.getCwd(), sessionManager: manager });
		const flow = (await loadExtension((pi) => registerFlow(pi, inProcessKernel), { cwd: manager.getCwd() })).tool("flow");
		const code = `const say = agent("cost-low", "Say it."); function flow() { return Array.from({ length: 40 }, (_, i) => String(i)).map((i) => say(i)); }`;
		expect((await flow.execute("f-1", { op: "start", code }, undefined, undefined, ctx)).isError).not.toBe(true);
		await Promise.all(jobs.getAllJobs().map((job) => job.promise));
		const status = await flow.execute("f-2", { op: "status" }, undefined, undefined, ctx);
		const text = status.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
		expect(text).toContain("This round of `agent()` calls was not started");
		expect(text).toContain('40 × agent("cost-low"): effort low');
		expect(text).not.toContain("#1");
	});
});

describe("completion prelude in Python", () => {
	test("checks each completion() before the real one and hands it the same arguments", () => {
		const { python } = completionPrelude("probe", async () => undefined);
		const script = `
import json
seen = []
def _bridge_call(name, args):
    seen.append([name, args["parameters"]])
    if "too much" in args["parameters"]["prompt"]: raise RuntimeError("over the limit")
def completion(prompt, *, model="default", system=None, schema=None):
    seen.append(["real", prompt, model, system])
    return "handle"
exec(${JSON.stringify(python)})
result = completion("ok", model="slow", system="s")
try: completion("too much")
except RuntimeError as error: refused = str(error)
print(json.dumps([completion.__name__, result, refused, seen]))
`;
		const run = Bun.spawnSync(["python3", "-c", script]);
		expect(run.stderr.toString()).toBe("");
		expect(JSON.parse(run.stdout.toString())).toEqual([
			"completion",
			"handle",
			"over the limit",
			[
				["__prelude__", { prompt: "ok", model: "slow", system: "s" }],
				["real", "ok", "slow", "s"],
				["__prelude__", { prompt: "too much" }],
			],
		]);
	});
});
describe("completion prelude in the JavaScript runtime", () => {
	test("checks each completion() before the real one, in the first cell and in later ones", async () => {
		const bridged: string[] = [];
		const prelude = completionPrelude("probe", async (parameters) =>
			JSON.stringify(parameters).includes("too much") ? "over the limit" : undefined,
		);
		const shown: string[] = [];
		const hooks: RuntimeHooks = {
			onText: (chunk) => shown.push(chunk),
			onDisplay: () => {},
			callTool: async (name, args) => {
				bridged.push(name);
				if (name !== "__prelude__") return { id: "completion-1" };
				const { parameters } = args as { parameters: unknown };
				return prelude.invoke?.(parameters, { session: {} as ToolSession, toolCallId: "p" });
			},
		};
		const runtime = new JsRuntime({ initialCwd: root, sessionId: "cost-guard" });
		const cell = async (prompt: string): Promise<string[]> => {
			bridged.length = 0;
			runtime.syncPreludes([{ name: prelude.name, exports: [...prelude.exports], source: prelude.javascript }]);
			const code = `await __omp_call_tool__("read", {}); try { await __omp_call_tool__("__completion__", { prompt: ${JSON.stringify(prompt)} }); } catch (error) { console.log(error.message); }`;
			await runtime.run(code, undefined, hooks);
			return [...bridged];
		};
		try {
			expect(await cell("ok")).toEqual(["read", "__prelude__", "__completion__"]);
			expect(await cell("too much")).toEqual(["read", "__prelude__"]);
			expect(shown.join("")).toContain("over the limit");
			expect(await cell("ok")).toEqual(["read", "__prelude__", "__completion__"]);
		} finally {
			runtime.dispose();
		}
	});
});
