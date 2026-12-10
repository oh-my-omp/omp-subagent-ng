import { describe, expect, test } from "bun:test";
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { BoundedSet, type DispatchAsk, lowTierRuntimeE2e } from "../extensions/_shared/dispatch-gates.ts";
import { installTaskSplitCheck } from "../extensions/task-split-check/index.ts";
import { stubExtensionApi, stubExtensionContext } from "../omomp-shared/host-stub.ts";
import { type LogRecord, loadExtension, recordingLogger } from "./extension-harness.ts";

const low = (task: string, solutionSpace?: string) => ({ name: "probe", agent: "task:low", task, solutionSpace });

describe("lowTierRuntimeE2e", () => {
	test.each([
		"Run the e2e suite against the staging build and report failures.",
		"Fix the parser. Then launch omp in a PTY and check the banner.",
		"- execute the acceptance checklist in the browser",
		"Start a playwright session and click through the login flow",
		"Run omp --model futureppo-pool/grok-4.5 -p 'hi' and capture the output",
		"Reproduce the crash in an OrbStack sandbox",
		"在 OrbStack 沙箱里运行 omp 并截图",
		"改完后跑一遍端到端验收",
	])("flags %p", (task) => {
		expect(lowTierRuntimeE2e([low(task)])).toEqual(["`probe`"]);
	});

	test.each([
		"Fix the flaky assertion in tests/e2e/login.spec.ts",
		"Rename runPtySession in src/pty-host.ts to startTerminal",
		"Read the sandbox config and summarize which mounts are writable",
		"Review the e2e suite for duplicated helpers",
		"Update the `run e2e` script name in package.json",
		"Run bun test tests/parser.test.ts and report the failures",
		"Run tsc; do not run the e2e suite",
		"只读分析 PTY 模块的结构，不要启动浏览器",
		"Start by reading the PTY module, then list its exports",
		"Run the smoke tests in tests/smoke.test.ts as acceptance",
		"运行 bun test 作为验收",
	])("allows %p", (task) => {
		expect(lowTierRuntimeE2e([low(task)])).toEqual([]);
	});

	test("the solution space alone can carry the runtime request", () => {
		expect(lowTierRuntimeE2e([low("Fix the login redirect", "Then run the e2e suite in a real browser")])).toEqual(["`probe`"]);
	});

	test("only task:low items are inspected, and steps replace task", () => {
		expect(
			lowTierRuntimeE2e([
				{ name: "mid", agent: "task:mid", task: "Run the e2e suite in a PTY" },
				{ name: "own", task: "Run the e2e suite in a PTY" },
				{ agent: " task:low ", steps: ["Edit src/a.ts", "Launch the browser and verify the page"] },
			]),
		).toEqual(["`item 3`"]);
	});
});

describe("low-tier E2E gate through task-split-check", () => {
	const logs: LogRecord[] = [];
	const prompts: string[] = [];
	const ask: DispatchAsk = () => async (_system, prompt) => {
		prompts.push(prompt);
		return { kind: "text", text: "split: false\nreport-limit: false" };
	};
	const ctx: ExtensionContext = stubExtensionContext({
		agent: { kind: "main", id: "Main", name: "main", depth: 0 },
		sessionManager: SessionManager.inMemory("/repo"),
	});
	const load = async () => {
		const loaded = await loadExtension((api) =>
			installTaskSplitCheck(stubExtensionApi({ on: api.on, logger: recordingLogger(logs) }), {
				ask,
				declares: () => Promise.resolve(false),
				memory: new BoundedSet(),
			}),
		);
		let id = 0;
		return (input: Record<string, unknown>) =>
			loaded.toolCall({ type: "tool_call", toolCallId: `e2e-${++id}`, toolName: "task", input }, ctx);
	};

	test("a mixed batch is refused naming only the task:low runtime item, before any model call", async () => {
		const call = await load();
		prompts.length = 0;
		const outcome = await call({
			context: "Run the e2e suite in a PTY once both items land.",
			tasks: [
				{ name: "verify", agent: "task:low", task: "Launch omp in a PTY and confirm the banner renders" },
				{ name: "accept", agent: "task:mid", task: "Run the e2e suite in a real browser" },
				{ name: "edit", agent: "task:low", task: "Fix the flaky assertion in tests/e2e/login.spec.ts" },
			],
		});
		expect(outcome?.block).toBe(true);
		expect(outcome?.reason).toContain("`verify`");
		expect(outcome?.reason).not.toContain("`accept`");
		expect(outcome?.reason).not.toContain("`edit`");
		expect(outcome?.reason).toContain("task:mid");
		expect(prompts).toHaveLength(0);
	});

	test("runtime wording only in the shared context does not refuse task:low edits", async () => {
		const call = await load();
		prompts.length = 0;
		const outcome = await call({
			context: "Run the e2e suite in a PTY after this lands.",
			tasks: [{ name: "edit", agent: "task:low", task: "Fix the flaky assertion in tests/e2e/login.spec.ts" }],
		});
		expect(outcome).toBeUndefined();
		expect(prompts).toHaveLength(1);
		expect(logs.filter((record) => record.level === "warn")).toEqual([]);
	});
});
