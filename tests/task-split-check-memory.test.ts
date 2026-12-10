import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { ExtensionAgentIdentity, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { BoundedSet, type DispatchAsk } from "../extensions/_shared/dispatch-gates.ts";
import { installTaskSplitCheck } from "../extensions/task-split-check/index.ts";
import { stubExtensionApi, stubExtensionContext } from "../omomp-shared/host-stub.ts";
import { type LogRecord, loadExtension, recordingLogger, type ToolCallOutcome } from "./extension-harness.ts";

const answers = new Map<string, string>();
let judgeCalls = 0;
const prompts: string[] = [];
let splitFlagged = false;
const logs: LogRecord[] = [];
let toolCallIds = 0;

const ask: DispatchAsk = () => async (_systemPrompt, prompt) => {
	judgeCalls += 1;
	prompts.push(prompt);
	for (const [fragment, line] of answers) {
		if (prompt.includes(fragment)) return { kind: "text", text: line };
	}
	return { kind: "text", text: [...answers.values()][0] ?? "split: false" };
};

type ToolCallHandler = (
	event: { toolName: string; input: Record<string, unknown> },
	ctx: ExtensionContext,
) => Promise<ToolCallOutcome | undefined>;

const loadSplitCheck = async (): Promise<{ handler: ToolCallHandler }> => {
	const loaded = await loadExtension((api) =>
		installTaskSplitCheck(stubExtensionApi({ on: api.on, logger: recordingLogger(logs) }), {
			ask,
			declares: () => Promise.resolve(splitFlagged),
			memory: new BoundedSet(),
		}),
	);
	return {
		handler: (event, ctx) => loaded.toolCall({ type: "tool_call", toolCallId: `task-${++toolCallIds}`, ...event }, ctx),
	};
};

const contextOf = (agent: ExtensionAgentIdentity): ExtensionContext =>
	stubExtensionContext({ agent, sessionManager: SessionManager.inMemory("/repo") });

const mainCtx = contextOf({ kind: "main", id: "Main", name: "main", depth: 0 });
const orchestratorCtx = contextOf({ kind: "sub", id: "Swarm", name: "swarm:orchestrator", depth: 1 });
const workerCtx = contextOf({ kind: "sub", id: "Swarm.Worker", name: "task:high", depth: 2 });

const dispatch = (context: string | undefined, task: string) => ({
	context,
	tasks: [{ name: "probe", agent: "task:low1", task }],
});

describe("task-split-check recall through tool_call", () => {
	beforeEach(() => {
		answers.clear();
		judgeCalls = 0;
		prompts.length = 0;
		splitFlagged = false;
		logs.length = 0;
	});

	afterEach(() => {
		expect(logs.filter((record) => record.level === "warn")).toEqual([]);
	});

	test("the split check judges only the swarm orchestrator's dispatches", async () => {
		const { handler } = await loadSplitCheck();
		splitFlagged = true;
		answers.set("audit the parser and rewrite the CLI", "split: true\nreport-limit: false");

		const blocked = await handler(
			{ toolName: "task", input: dispatch(undefined, "audit the parser and rewrite the CLI") },
			orchestratorCtx,
		);
		expect(blocked?.block).toBe(true);
		expect(blocked?.reason).toContain("`probe` 把多个主题塞给了一个 agent");

		for (const ctx of [mainCtx, workerCtx]) {
			const passed = await handler({ toolName: "task", input: dispatch(undefined, "audit the parser and rewrite the CLI") }, ctx);
			expect(passed).toBeUndefined();
		}
	});

	test("miss judges, identical repeat recalls, boundary-shifted content judges again", async () => {
		const { handler } = await loadSplitCheck();
		answers.set("run the probe command", "report-limit: false");

		const first = await handler({ toolName: "task", input: dispatch("evidence-context", "run the probe command") }, mainCtx);
		expect(first).toBeUndefined();
		expect(judgeCalls).toBe(1);

		const repeat = await handler({ toolName: "task", input: dispatch("evidence-context", "run the probe command") }, mainCtx);
		expect(repeat).toBeUndefined();
		expect(judgeCalls).toBe(1);

		const shifted = await handler({ toolName: "task", input: dispatch("evidence-contex", "trun the probe command") }, mainCtx);
		expect(shifted).toBeUndefined();
		expect(judgeCalls).toBe(2);
		expect(prompts).toHaveLength(2);
		expect(prompts[0]).toBe("<shared-context>\nevidence-context\n</shared-context>\n<assignment>\nrun the probe command\n</assignment>");
		expect(prompts[1]).toBe("<shared-context>\nevidence-contex\n</shared-context>\n<assignment>\ntrun the probe command\n</assignment>");
	});

	test("an explicit outputSchema turns the item strict unless the caller chose a schemaMode", async () => {
		const { handler } = await loadSplitCheck();
		answers.set("<assignment>", "report-limit: false");
		const schema = { type: "object", properties: { report: { type: "string" } } };
		const batch = await handler(
			{
				toolName: "task",
				input: {
					context: "ctx",
					tasks: [
						{ name: "typed", agent: "task:low1", task: "one", outputSchema: schema },
						{ name: "loose", agent: "task:low1", task: "two", outputSchema: '{"type":"object"}', schemaMode: "permissive" },
						{ name: "plain", agent: "task:low1", task: "three" },
						{ name: "open", agent: "task:low1", task: "four", outputSchema: true },
					],
				},
			},
			mainCtx,
		);
		expect(batch?.block).toBeUndefined();
		expect(batch?.input).toEqual({
			context: "ctx",
			tasks: [
				{ name: "typed", agent: "task:low1", task: "one", outputSchema: schema, schemaMode: "strict" },
				{ name: "loose", agent: "task:low1", task: "two", outputSchema: '{"type":"object"}', schemaMode: "permissive" },
				{ name: "plain", agent: "task:low1", task: "three" },
				{ name: "open", agent: "task:low1", task: "four", outputSchema: true },
			],
		});

		const flat = await handler(
			{ toolName: "task", input: { agent: "task:low1", task: "one", outputSchema: '{"type":"object"}' } },
			mainCtx,
		);
		expect(flat?.input).toEqual({ agent: "task:low1", task: "one", outputSchema: '{"type":"object"}', schemaMode: "strict" });
		expect(await handler({ toolName: "task", input: { agent: "task:low1", task: "five" } }, mainCtx)).toBeUndefined();
	});

	test("normalization variants share one memory entry", async () => {
		const { handler } = await loadSplitCheck();
		answers.set("do one thing", "report-limit: false");

		const callsBefore = judgeCalls;
		const first = await handler({ toolName: "task", input: dispatch(undefined, "  do one thing  ") }, mainCtx);
		expect(first).toBeUndefined();
		expect(judgeCalls).toBe(callsBefore + 1);

		for (const context of ["", "   "]) {
			const again = await handler({ toolName: "task", input: dispatch(context, "do one thing") }, mainCtx);
			expect(again).toBeUndefined();
		}
		expect(judgeCalls).toBe(callsBefore + 1);
	});
});
