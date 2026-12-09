import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { TODO_READ_EVENT } from "../omomp-shared/todo-read.ts";

let judgeReply = "DONE\nAll verified.";
let declared = true;
const seenRoles: (readonly string[])[] = [];
const seenPrompts: string[] = [];

mock.module("../extensions/_shared/role-chain.ts", () => ({
	completeRoleChain: async (_ctx: unknown, roles: readonly string[], _systemPrompt: string, prompt: string) => {
		seenRoles.push(roles);
		seenPrompts.push(prompt);
		return {
			kind: "text",
			text: judgeReply,
			stopReason: "stop",
			model: { role: "default", model: { provider: "p", id: "judge" }, level: undefined },
			failures: [],
		};
	},
	resolveRoles: () => ({ kind: "resolved", purpose: "default", models: [] }),
	completeResolvedRoles: async () => ({ kind: "no-model" }),
}));

mock.module("../extensions/_shared/agent-definition.ts", () => ({
	declaresFlag: () => Promise.resolve(declared),
}));

const { default: taskCompletionJudge } = await import("../extensions/task-completion-judge/index.ts");

type ToolCallHandler = (
	event: { toolName: string; toolCallId: string; input: unknown },
	ctx: ExtensionContext,
) => Promise<{ block?: boolean; reason?: string } | undefined>;

type ToolOutput = { readonly name: string; readonly args: Record<string, string>; readonly text: string };

const EDIT_OUTPUT: readonly ToolOutput[] = [{ name: "edit", args: { path: "src/x.ts" }, text: "edited" }];

const todoWith = (openItems: readonly { phase: string; title: string; explanation: string | null }[]) => ({
	mode: "reply" as const,
	value: {
		kind: "ok",
		goal: null,
		openItems,
		counts: { pending: openItems.length, in_progress: 0, completed: 1, abandoned: 0 },
	},
});

function setup(
	todoResponse?: { readonly mode: "none" } | { readonly mode: "reply"; readonly value: unknown },
	outputs: readonly ToolOutput[] = EDIT_OUTPUT,
) {
	let toolCall: ToolCallHandler | undefined;
	const warnings: string[] = [];
	const pi = {
		on: (event: string, handler: ToolCallHandler) => {
			if (event === "tool_call") toolCall = handler;
		},
		events: {
			emit: (event: string, payload: { reply?: (value: unknown) => void }) => {
				if (event !== TODO_READ_EVENT || !todoResponse || todoResponse.mode === "none") return;
				payload.reply?.(todoResponse.value);
			},
		},
		logger: {
			info: () => {},
			warn: (message: string) => warnings.push(message),
		},
	} as unknown as ExtensionAPI;

	taskCompletionJudge(pi);
	if (!toolCall) throw new Error("task-completion-judge did not register a tool_call handler");

	const sessionFile = `/tmp/completion-judge-${crypto.randomUUID()}.jsonl`;
	AgentRegistry.global().register({
		id: "Worker-1",
		displayName: "task:low",
		kind: "sub",
		status: "running",
		sessionFile,
		session: {} as never,
	});

	const ctx = {
		agent: { kind: "sub", id: "Worker-1", name: "task:low", depth: 2 },
		getSystemPrompt: () => ["System prompt"],
		sessionManager: {
			getSessionFile: () => sessionFile,
			getCwd: () => "/repo",
			getBranch: () => [
				{ type: "session_init", task: "Implement feature X and run tests" },
				...outputs.flatMap((output, index) => [
					{
						type: "message",
						message: {
							role: "assistant",
							content: [{ type: "toolCall", id: `tc-${index + 1}`, name: output.name, arguments: output.args }],
						},
					},
					{
						type: "message",
						message: {
							role: "toolResult",
							toolCallId: `tc-${index + 1}`,
							isError: false,
							content: [{ type: "text", text: output.text }],
						},
					},
				]),
			],
		},
	} as unknown as ExtensionContext;

	return { toolCall, ctx, warnings };
}

describe("task-completion-judge", () => {
	beforeEach(() => {
		judgeReply = "DONE\nAll verified.";
		declared = true;
		seenRoles.length = 0;
		seenPrompts.length = 0;
	});

	afterEach(() => {
		AgentRegistry.resetGlobalForTests();
	});

	test("continues auditing and bounces NOT_DONE when omp-todo-ng is not installed (no_reply)", async () => {
		judgeReply = "NOT_DONE\nTests were not run.";
		const { toolCall, ctx, warnings } = setup({ mode: "none" });
		const first = await toolCall({ toolName: "yield", toolCallId: "y-1", input: { data: { report: "done" } } }, ctx);
		expect(first?.block).toBe(true);
		expect(first?.reason).toContain("Tests were not run.");
		expect(seenRoles[0]).toEqual(["task-completion-judge", "omp-subagent-ng", "default"]);
		expect(seenPrompts[0]).toContain("<worker-goal>\n(none)\n</worker-goal>");
		expect(warnings).toEqual([]);

		const second = await toolCall({ toolName: "yield", toolCallId: "y-2", input: { data: { report: "done again" } } }, ctx);
		expect(second).toBeUndefined();
	});

	test("continues auditing when omp-todo-ng replies unavailable or malformed", async () => {
		judgeReply = "NOT_DONE\nMissing check.";
		const unavail = setup({ mode: "reply", value: { kind: "unavailable" } });
		expect((await unavail.toolCall({ toolName: "yield", toolCallId: "y-1", input: { data: { report: "x" } } }, unavail.ctx))?.block).toBe(
			true,
		);
		expect(unavail.warnings).toEqual([]);

		const bad = setup({ mode: "reply", value: { kind: "bogus" } });
		expect((await bad.toolCall({ toolName: "yield", toolCallId: "y-1", input: { data: { report: "x" } } }, bad.ctx))?.block).toBe(true);
		expect(bad.warnings.length).toBeGreaterThan(0);
	});

	test("a 1.5 KB tool result and a 10 KB report reach the judge whole", async () => {
		const record = JSON.stringify(
			{
				id: "20261208T191324Z-ab12cd",
				capture: { command: "bash -x install.sh", cwd: "/tmp/t23" },
				startedAt: "2026-12-08T19:13:24.155Z",
				endedAt: "2026-12-08T19:13:46.458Z",
				exit: { kind: "exited", code: 0 },
				stdout: Array.from({ length: 16 }, (_, line) => `line ${line + 1}: community.proxmox resolved from /tmp/t23/fresh-collections-2`),
			},
			null,
			2,
		);
		expect(record.length).toBeGreaterThan(1_400);
		const report = Array.from(
			{ length: 160 },
			(_, n) => `Finding ${n + 1}: Vdm.java:${170 + n} keeps fieldRead recursion for case ${n}.`,
		).join("\n");
		expect(report.length).toBeGreaterThan(10_000);
		const { toolCall, ctx } = setup({ mode: "none" }, [{ name: "read", args: { path: "record.json" }, text: record }]);

		await toolCall({ toolName: "yield", toolCallId: "y-1", input: { data: { report } } }, ctx);

		expect(seenPrompts[0]).toContain(record);
		expect(seenPrompts[0]).toContain(JSON.stringify({ report }));
		expect(seenPrompts[0]).not.toContain("chars omitted");
	});

	test("a 40,000-character output reaches the judge with only its middle 24,000 characters omitted", async () => {
		const output = "x".repeat(40_000);
		const { toolCall, ctx } = setup({ mode: "none" }, [{ name: "bash", args: { command: "cat big.log" }, text: output }]);

		await toolCall({ toolName: "yield", toolCallId: "y-1", input: { data: { report: "read big.log" } } }, ctx);

		expect(seenPrompts[0]).toContain("\n…[24000 chars omitted]…\n");
	});

	test("a dozen 12 KB code outputs all fit the judge's 60k-token budget", async () => {
		const outputs = Array.from({ length: 12 }, (_, n) => ({
			name: "read",
			args: { path: `src/module-${n}.ts` },
			text: Array.from({ length: 300 }, (_, line) => `export const value${n}_${line} = compute(${line}, "${n}");`)
				.join("\n")
				.slice(0, 12_000),
		}));
		const { toolCall, ctx } = setup({ mode: "none" }, outputs);

		await toolCall({ toolName: "yield", toolCallId: "y-1", input: { data: { report: "read every module" } } }, ctx);

		expect(seenPrompts[0]).toContain('<tool-calls shown="12" total="12">');
	});

	test("bounces DONE once when omp-todo-ng reports open items", async () => {
		judgeReply = "DONE\nAll code changes verified.";
		const { toolCall, ctx } = setup({
			mode: "reply",
			value: {
				kind: "ok",
				goal: { objective: "Ship X", measure: "bun test", doneWhen: "tests green" },
				openItems: [{ phase: "Verify", title: "Run bun test", explanation: null }],
				counts: { pending: 1, in_progress: 0, completed: 1, abandoned: 0 },
			},
		});
		const first = await toolCall({ toolName: "yield", toolCallId: "y-1", input: { data: { report: "done" } } }, ctx);
		expect(first?.block).toBe(true);
		expect(first?.reason).toContain("Verify: Run bun test");
		expect(seenPrompts[0]).toContain("Objective: Ship X");

		const second = await toolCall({ toolName: "yield", toolCallId: "y-2", input: { data: { report: "done" } } }, ctx);
		expect(second).toBeUndefined();
	});

	test("a terminal yield after a NOT_DONE bounce passes without another judge call when no todo item is open", async () => {
		judgeReply = "NOT_DONE\nTests were not run.";
		const { toolCall, ctx } = setup(todoWith([]));
		const first = await toolCall({ toolName: "yield", toolCallId: "y-1", input: { data: { report: "done" } } }, ctx);
		expect(first?.block).toBe(true);

		const second = await toolCall({ toolName: "yield", toolCallId: "y-2", input: { data: { report: "done again" } } }, ctx);
		const third = await toolCall({ toolName: "yield", toolCallId: "y-3", input: { data: { report: "done once more" } } }, ctx);
		expect(second).toBeUndefined();
		expect(third).toBeUndefined();
		expect(seenPrompts).toHaveLength(1);
	});

	test("a terminal yield after a NOT_DONE bounce that followed the todo reminder passes without another judge call", async () => {
		const { toolCall, ctx } = setup(todoWith([{ phase: "Verify", title: "Run bun test", explanation: null }]));
		judgeReply = "DONE\nAll code changes verified.";
		const reminded = await toolCall({ toolName: "yield", toolCallId: "y-1", input: { data: { report: "done" } } }, ctx);
		expect(reminded?.reason).toContain("Verify: Run bun test");
		judgeReply = "NOT_DONE\nTests were not run.";
		const bounced = await toolCall({ toolName: "yield", toolCallId: "y-2", input: { data: { report: "done" } } }, ctx);
		expect(bounced?.reason).toContain("Tests were not run.");

		const third = await toolCall({ toolName: "yield", toolCallId: "y-3", input: { data: { report: "done" } } }, ctx);
		expect(third).toBeUndefined();
		expect(seenPrompts).toHaveLength(2);
	});

	test("a yield after a NOT_DONE bounce is still judged while an open todo item was never reminded", async () => {
		const openTodo = todoWith([{ phase: "Verify", title: "Run bun test", explanation: null }]);
		judgeReply = "NOT_DONE\nTests were not run.";
		const reminded = setup(openTodo);
		expect((await reminded.toolCall({ toolName: "yield", toolCallId: "y-1", input: { data: { report: "x" } } }, reminded.ctx))?.block).toBe(
			true,
		);
		judgeReply = "DONE\nAll code changes verified.";
		const reminder = await reminded.toolCall({ toolName: "yield", toolCallId: "y-2", input: { data: { report: "x" } } }, reminded.ctx);
		expect(reminder?.block).toBe(true);
		expect(reminder?.reason).toContain("Verify: Run bun test");
		expect(seenPrompts).toHaveLength(2);

		seenPrompts.length = 0;
		judgeReply = "NOT_DONE\nTests were not run.";
		const passed = setup(openTodo);
		expect((await passed.toolCall({ toolName: "yield", toolCallId: "y-1", input: { data: { report: "x" } } }, passed.ctx))?.block).toBe(
			true,
		);
		expect(await passed.toolCall({ toolName: "yield", toolCallId: "y-2", input: { data: { report: "x" } } }, passed.ctx)).toBeUndefined();
		expect(await passed.toolCall({ toolName: "yield", toolCallId: "y-3", input: { data: { report: "x" } } }, passed.ctx)).toBeUndefined();
		expect(seenPrompts).toHaveLength(2);
	});

	test("non-terminal yields and agents that do not declare completionJudge pass without a judge call", async () => {
		judgeReply = "NOT_DONE\nTests were not run.";
		const { toolCall, ctx } = setup({ mode: "none" });
		expect(
			await toolCall({ toolName: "yield", toolCallId: "y-1", input: { type: ["findings"], data: { findings: "x" } } }, ctx),
		).toBeUndefined();
		expect(
			await toolCall({ toolName: "yield", toolCallId: "y-2", input: { error: "blocked on missing credentials" } }, ctx),
		).toBeUndefined();

		declared = false;
		expect(await toolCall({ toolName: "yield", toolCallId: "y-3", input: { data: { report: "done" } } }, ctx)).toBeUndefined();
		expect(seenPrompts).toEqual([]);
	});
});
