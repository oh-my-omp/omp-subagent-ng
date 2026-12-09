import { beforeEach, describe, expect, mock, test } from "bun:test";
import type { RoleModel } from "../extensions/_shared/roles.ts";

let chain: RoleModel[] = [];
const model = (id: string): RoleModel => ({
	role: "default",
	model: { provider: "p", id } as never,
	level: undefined,
});

const answers = new Map<string, string>();
let judgeCalls = 0;
const prompts: string[] = [];
const seenRoles: (readonly string[])[] = [];

mock.module("../extensions/_shared/role-chain.ts", () => ({
	resolveRoles: (_ctx: unknown, roles: readonly string[]) => {
		seenRoles.push(roles);
		return { kind: "resolved", purpose: roles[0] ?? "", models: chain };
	},
	completeResolvedRoles: async (
		_ctx: unknown,
		_roles: unknown,
		_systemPrompt: string,
		prompt: string,
		_effort: unknown,
		_signal: AbortSignal,
		_budget: unknown,
		_accepts: (stopReason: string) => boolean,
	) => {
		judgeCalls += 1;
		prompts.push(prompt);
		for (const [fragment, line] of answers) {
			if (prompt.includes(fragment)) {
				return {
					kind: "text",
					text: line,
					stopReason: "stop",
					model: { model: { provider: "p", id: "judge" } },
					failures: [],
				};
			}
		}
		const fallback = [...answers.values()][0] ?? "split: false";
		return {
			kind: "text",
			text: fallback,
			stopReason: "stop",
			model: { model: { provider: "p", id: "judge" } },
			failures: [],
		};
	},
}));

mock.module("../extensions/_shared/roles.ts", () => ({
	roleModels: () => chain,
	modelLabel: (m: { provider: string; id: string }) => `${m.provider}/${m.id}`,
}));

let splitFlagged = false;

mock.module("../extensions/_shared/agent-definition.ts", () => ({
	declaresFlag: () => Promise.resolve(splitFlagged),
}));

type ToolCallHandler = (
	event: { toolName: string; input: unknown },
	ctx: unknown,
) => Promise<{ block?: boolean; reason?: string } | undefined>;

const loadExtension = async (): Promise<{ handler: ToolCallHandler; pi: { logger: { info(): void; warn(): void } } }> => {
	let handler: ToolCallHandler | undefined;
	const logged: { level: string; message: string }[] = [];
	const pi = {
		on: (_event: string, h: ToolCallHandler) => {
			handler = h;
		},
		logger: {
			info: (message: string) => {
				logged.push({ level: "info", message });
			},
			warn: (message: string) => {
				logged.push({ level: "warn", message });
			},
		},
	} as never;
	const { default: taskSplitCheck } = await import("../extensions/task-split-check/index.ts");
	taskSplitCheck(pi);
	if (handler === undefined) throw new Error("task-split-check did not register a tool_call handler");
	return { handler, pi: pi as never };
};

const mainCtx = {
	agent: { kind: "main", id: "Main", name: "main", depth: 0 },
	sessionManager: { getCwd: () => "/repo", getSessionId: () => "main-session", getSessionFile: () => undefined },
	modelRegistry: { resolver: () => undefined },
} as never;

const orchestratorCtx = {
	agent: { kind: "sub", id: "Swarm", name: "swarm:orchestrator", depth: 1 },
	sessionManager: { getCwd: () => "/repo", getSessionId: () => "orchestrator-session", getSessionFile: () => undefined },
	modelRegistry: { resolver: () => undefined },
} as never;

const workerCtx = {
	agent: { kind: "sub", id: "Swarm.Worker", name: "task:high", depth: 2 },
	sessionManager: { getCwd: () => "/repo", getSessionId: () => "worker-session", getSessionFile: () => undefined },
	modelRegistry: { resolver: () => undefined },
} as never;

const dispatch = (context: string | undefined, task: string) => ({
	context,
	tasks: [{ name: "probe", agent: "task:low1", task }],
});

describe("task-split-check recall through tool_call", () => {
	beforeEach(() => {
		chain = [model("judge")];
		answers.clear();
		judgeCalls = 0;
		prompts.length = 0;
		seenRoles.length = 0;
		splitFlagged = false;
	});

	test("uses the unified role fallback chain including omp-subagent-ng", async () => {
		const { handler } = await loadExtension();
		answers.set("check role chain", "report-limit: false");
		await handler({ toolName: "task", input: dispatch(undefined, "check role chain") }, mainCtx);
		expect(seenRoles[0]).toEqual(["task-split-check", "omp-subagent-ng", "default"]);
	});

	test("the split check judges only the swarm orchestrator's dispatches", async () => {
		const { handler } = await loadExtension();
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
		const { handler } = await loadExtension();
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

	test("normalization variants share one memory entry", async () => {
		const { handler } = await loadExtension();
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
