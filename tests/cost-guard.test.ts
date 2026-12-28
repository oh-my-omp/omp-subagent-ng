import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import { Settings } from "@oh-my-pi/pi-coding-agent";
import { JsRuntime, type RuntimeHooks } from "@oh-my-pi/pi-coding-agent/eval/js/shared/runtime";
import type { EvalPreludeDefinition } from "@oh-my-pi/pi-coding-agent/eval/preludes";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import type { DispatchAsk } from "../extensions/_shared/dispatch-gates.ts";
import { installCostGuard } from "../extensions/cost-guard/index.ts";
import { completionPrelude } from "../extensions/cost-guard/prelude.ts";
import { stubExtensionContext } from "../omomp-shared/host-stub.ts";
import { hostSessions, loadExtension, MAIN_AGENT } from "./extension-harness.ts";

const root = mkdtempSync(join(tmpdir(), "osm-cost-guard-"));
const sessions = hostSessions();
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

async function setup(options: { readonly budget?: unknown; readonly host?: Partial<EvalSession> } = {}) {
	const cwd = join(root, `project-${++projects}`);
	mkdirSync(join(cwd, ".omp"), { recursive: true });
	if (options.budget !== undefined) {
		const overrides = { settings: { "omp-subagent-ng": { "preflight.budget": options.budget } } };
		writeFileSync(join(cwd, ".omp", "plugin-overrides.json"), JSON.stringify(overrides));
	}
	const settings = Settings.isolated();
	const evalSession: EvalSession = { settings, ...options.host };
	const evalTool = { name: "eval", session: evalSession } as unknown as AgentTool;
	const manager = SessionManager.inMemory(cwd);
	const session = sessions.create({ agentId: "Main", settings, sessionManager: manager, toolRegistry: new Map([["eval", evalTool]]) });
	AgentRegistry.global().register({ id: "Main", displayName: "main", kind: "main", status: "running", session });
	const ctx = stubExtensionContext({ agent: MAIN_AGENT, cwd, sessionManager: manager });
	const loaded = await loadExtension((pi) => installCostGuard(pi, allA), { cwd });
	let calls = 0;
	return {
		evalSession,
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
	});
});

describe("completion prelude in the JavaScript runtime", () => {
	test("checks each completion() before the real one, in the first cell and in later ones", async () => {
		const bridged: string[] = [];
		const prelude = completionPrelude(async (parameters) =>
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
