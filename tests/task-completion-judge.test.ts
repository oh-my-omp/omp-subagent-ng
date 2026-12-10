import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { type CompletionJudgePorts, installTaskCompletionJudge } from "../extensions/task-completion-judge/index.ts";
import { stubExtensionApi, stubExtensionContext } from "../omomp-shared/host-stub.ts";
import { isTodoReadRequest, TODO_READ_EVENT } from "../omomp-shared/todo-read.ts";
import {
	assistantToolCall,
	type LogRecord,
	loadExtension,
	recordingLogger,
	type ToolCallOutcome,
	toolResult,
} from "./extension-harness.ts";

const sessionsDir = mkdtempSync(join(tmpdir(), "osm-completion-judge-"));
afterAll(() => rmSync(sessionsDir, { recursive: true, force: true }));

let judgeReply = "DONE\nAll verified.";
let declared = true;
const seenRoles: (readonly string[])[] = [];
const seenPrompts: string[] = [];

const ports: CompletionJudgePorts = {
	complete: async (_ctx, roles, prompt) => {
		seenRoles.push(roles);
		seenPrompts.push(prompt);
		return { kind: "text", text: judgeReply };
	},
	declaresJudge: () => Promise.resolve(declared),
};

type ToolCallHandler = (
	event: { toolName: string; toolCallId: string; input: Record<string, unknown> },
	ctx: ExtensionContext,
) => Promise<ToolCallOutcome | undefined>;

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

async function setup(
	todoResponse?: { readonly mode: "none" } | { readonly mode: "reply"; readonly value: unknown },
	outputs: readonly ToolOutput[] = EDIT_OUTPUT,
) {
	const logs: LogRecord[] = [];
	const events = new EventBus();
	events.on(TODO_READ_EVENT, (request) => {
		if (todoResponse?.mode === "reply" && isTodoReadRequest(request)) request.reply(todoResponse.value);
	});
	const loaded = await loadExtension(
		(api) => installTaskCompletionJudge(stubExtensionApi({ on: api.on, events: api.events, logger: recordingLogger(logs) }), ports),
		{ events },
	);

	const sessionManager = SessionManager.create("/repo", sessionsDir);
	sessionManager.appendSessionInit({ systemPrompt: ["System prompt"], task: "Implement feature X and run tests", tools: [] });
	for (const [index, output] of outputs.entries()) {
		sessionManager.appendMessage(assistantToolCall(`tc-${index + 1}`, output.name, output.args));
		sessionManager.appendMessage(toolResult(`tc-${index + 1}`, output.name, output.text));
	}
	AgentRegistry.global().register({
		id: "Worker-1",
		displayName: "task:low",
		kind: "sub",
		status: "running",
		sessionFile: sessionManager.getSessionFile(),
		session: null,
	});

	const ctx = stubExtensionContext({
		agent: { kind: "sub", id: "Worker-1", name: "task:low", depth: 2 },
		getSystemPrompt: () => ["System prompt"],
		sessionManager,
	});
	const toolCall: ToolCallHandler = (event, context) => loaded.toolCall({ type: "tool_call", ...event }, context);
	const warnings = () => logs.filter((record) => record.level === "warn").map((record) => record.message);
	return { toolCall, ctx, warnings, sessionManager };
}

const delivered = (sessionManager: SessionManager, id: string, data: Record<string, unknown>): void => {
	sessionManager.appendMessage(assistantToolCall(id, "yield", { data }));
	sessionManager.appendMessage(toolResult(id, "yield", "Result submitted."));
};

const message = (sessionManager: SessionManager, text: string, fromParent: boolean): void => {
	sessionManager.appendCustomMessageEntry("irc:incoming", `<message>${text}</message>`, true, {
		id: `m-${text.length}`,
		from: fromParent ? "Main" : "Peer",
		message: text,
		...(fromParent ? { fromParent: true } : {}),
	});
};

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
		const { toolCall, ctx, warnings } = await setup({ mode: "none" });
		const first = await toolCall({ toolName: "yield", toolCallId: "y-1", input: { data: { report: "done" } } }, ctx);
		expect(first?.block).toBe(true);
		expect(first?.reason).toContain("Tests were not run.");
		expect(seenRoles[0]).toEqual(["task-completion-judge", "omp-subagent-ng", "default"]);
		expect(seenPrompts[0]).toContain("<worker-goal>\n(none)\n</worker-goal>");
		expect(warnings()).toEqual([]);

		const second = await toolCall({ toolName: "yield", toolCallId: "y-2", input: { data: { report: "done again" } } }, ctx);
		expect(second).toBeUndefined();
	});

	test("continues auditing when omp-todo-ng replies unavailable or malformed", async () => {
		judgeReply = "NOT_DONE\nMissing check.";
		const unavail = await setup({ mode: "reply", value: { kind: "unavailable" } });
		expect((await unavail.toolCall({ toolName: "yield", toolCallId: "y-1", input: { data: { report: "x" } } }, unavail.ctx))?.block).toBe(
			true,
		);
		expect(unavail.warnings()).toEqual([]);

		const bad = await setup({ mode: "reply", value: { kind: "bogus" } });
		expect((await bad.toolCall({ toolName: "yield", toolCallId: "y-1", input: { data: { report: "x" } } }, bad.ctx))?.block).toBe(true);
		expect(bad.warnings().length).toBeGreaterThan(0);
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
		const { toolCall, ctx } = await setup({ mode: "none" }, [{ name: "read", args: { path: "record.json" }, text: record }]);

		await toolCall({ toolName: "yield", toolCallId: "y-1", input: { data: { report } } }, ctx);

		expect(seenPrompts[0]).toContain(record);
		expect(seenPrompts[0]).toContain(JSON.stringify({ report }));
		expect(seenPrompts[0]).not.toContain("chars omitted");
	});

	test("a 40,000-character output reaches the judge with only its middle 24,000 characters omitted", async () => {
		const output = "x".repeat(40_000);
		const { toolCall, ctx } = await setup({ mode: "none" }, [{ name: "bash", args: { command: "cat big.log" }, text: output }]);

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
		const { toolCall, ctx } = await setup({ mode: "none" }, outputs);

		await toolCall({ toolName: "yield", toolCallId: "y-1", input: { data: { report: "read every module" } } }, ctx);

		expect(seenPrompts[0]).toContain('<tool-calls shown="12" total="12">');
	});

	test("bounces DONE once when omp-todo-ng reports open items", async () => {
		judgeReply = "DONE\nAll code changes verified.";
		const { toolCall, ctx } = await setup({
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
		const { toolCall, ctx } = await setup(todoWith([]));
		const first = await toolCall({ toolName: "yield", toolCallId: "y-1", input: { data: { report: "done" } } }, ctx);
		expect(first?.block).toBe(true);

		const second = await toolCall({ toolName: "yield", toolCallId: "y-2", input: { data: { report: "done again" } } }, ctx);
		const third = await toolCall({ toolName: "yield", toolCallId: "y-3", input: { data: { report: "done once more" } } }, ctx);
		expect(second).toBeUndefined();
		expect(third).toBeUndefined();
		expect(seenPrompts).toHaveLength(1);
	});

	test("a terminal yield after a NOT_DONE bounce that followed the todo reminder passes without another judge call", async () => {
		const { toolCall, ctx } = await setup(todoWith([{ phase: "Verify", title: "Run bun test", explanation: null }]));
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
		const reminded = await setup(openTodo);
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
		const passed = await setup(openTodo);
		expect((await passed.toolCall({ toolName: "yield", toolCallId: "y-1", input: { data: { report: "x" } } }, passed.ctx))?.block).toBe(
			true,
		);
		expect(await passed.toolCall({ toolName: "yield", toolCallId: "y-2", input: { data: { report: "x" } } }, passed.ctx)).toBeUndefined();
		expect(await passed.toolCall({ toolName: "yield", toolCallId: "y-3", input: { data: { report: "x" } } }, passed.ctx)).toBeUndefined();
		expect(seenPrompts).toHaveLength(2);
	});

	test("a follow-up from the parent after a delivered yield opens a new round judged against the follow-up alone", async () => {
		const { toolCall, ctx, sessionManager } = await setup({ mode: "none" });
		expect(await toolCall({ toolName: "yield", toolCallId: "y-1", input: { data: { report: "done" } } }, ctx)).toBeUndefined();
		expect(await toolCall({ toolName: "yield", toolCallId: "y-1b", input: { data: { report: "again" } } }, ctx)).toBeUndefined();
		expect(seenPrompts).toHaveLength(1);
		delivered(sessionManager, "y-1", { report: "done" });

		message(sessionManager, "FYI the CI is green", false);
		expect(await toolCall({ toolName: "yield", toolCallId: "y-peer", input: { data: { report: "noted" } } }, ctx)).toBeUndefined();
		expect(seenPrompts).toHaveLength(1);

		message(sessionManager, "Also document feature X in README.md", true);
		sessionManager.appendMessage(assistantToolCall("tc-docs", "edit", { path: "README.md" }));
		sessionManager.appendMessage(toolResult("tc-docs", "edit", "edited"));
		judgeReply = "NOT_DONE\nREADME.md was edited but the feature X section is missing.";
		const bounced = await toolCall({ toolName: "yield", toolCallId: "y-2", input: { data: { report: "documented" } } }, ctx);
		expect(bounced?.block).toBe(true);
		expect(bounced?.reason).toContain("feature X section is missing");
		expect(seenPrompts[1]).toContain("<assignment>\nAlso document feature X in README.md\n</assignment>");
		expect(seenPrompts[1]).not.toContain("Implement feature X and run tests");
		expect(seenPrompts[1]).toContain('<tool-calls shown="1" total="1">');
	});

	test("a declared blocked submission is judged on its evidence and skips the todo reminder when accepted", async () => {
		const { toolCall, ctx } = await setup(todoWith([{ phase: "Ship", title: "Publish the release", explanation: null }]), [
			{ name: "bash", args: { command: "gh release create v1" }, text: "HTTP 401: Bad credentials" },
		]);
		judgeReply = "DONE\nThe 401 from gh shows the missing credential.";
		const outcome = await toolCall(
			{
				toolName: "yield",
				toolCallId: "y-1",
				input: { data: { status: "blocked", report: "gh release create fails with HTTP 401; the release token is missing" } },
			},
			ctx,
		);
		expect(outcome).toBeUndefined();
		expect(seenPrompts[0]).toContain("<declared-status>\nblocked: the worker reports a blocker instead of the result\n</declared-status>");
	});

	test("non-terminal yields and agents that do not declare completionJudge pass without a judge call", async () => {
		judgeReply = "NOT_DONE\nTests were not run.";
		const { toolCall, ctx } = await setup({ mode: "none" });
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
