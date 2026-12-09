import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import type { AssistantMessage, ToolResultMessage } from "@oh-my-pi/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { JOB_RESULT_CUSTOM_TYPE, type JobResultData } from "@oh-my-pi/pi-coding-agent/session/transcript/tool-execution";

const seenPrompts: string[] = [];

mock.module("../extensions/_shared/role-chain.ts", () => ({
	completeRoleChain: async (_ctx: unknown, _roles: readonly string[], _systemPrompt: string, prompt: string) => {
		seenPrompts.push(prompt);
		return {
			kind: "text",
			text: "DONE\nVerified.",
			stopReason: "stop",
			model: { role: "default", model: { provider: "p", id: "judge" }, level: undefined },
			failures: [],
		};
	},
	resolveRoles: () => ({ kind: "resolved", purpose: "default", models: [] }),
	completeResolvedRoles: async () => ({ kind: "no-model" }),
}));

mock.module("../extensions/_shared/agent-definition.ts", () => ({
	declaresFlag: () => Promise.resolve(true),
}));

const { default: taskCompletionJudge } = await import("../extensions/task-completion-judge/index.ts");

type ToolCallHandler = (
	event: { toolName: string; toolCallId: string; input: unknown },
	ctx: ExtensionContext,
) => Promise<{ block?: boolean; reason?: string } | undefined>;

const USAGE: AssistantMessage["usage"] = {
	input: 1,
	output: 1,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 2,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const CALL_ID = "call_jCHIObxgSddhB9FlsPLHiwsZ";
const PLACEHOLDER = "[backgrounded as python3-2, deadline 660s total; result arrives as follow-up; never poll]";
const JOB_OUTPUT = [
	"check pid 33986 direct child 34066 stage /tmp/ssot-check-KgCfQD",
	"PASS 全量：0 个错误，2 个警告",
	"EXIT=0",
	"status pid 33989 direct child 34060 stage /tmp/ssot-check-kOToi1",
	"EXIT=0",
	"[took 4.78s]",
].join("\n");

function newSession(): SessionManager {
	const manager = SessionManager.inMemory("/repo");
	manager.appendSessionInit({
		systemPrompt: ["System prompt"],
		task: "Run both acceptance CLIs and report their PIDs and exit codes.",
		tools: ["bash", "yield"],
	});
	return manager;
}

function callTool(
	manager: SessionManager,
	id: string,
	command: string,
	result: Pick<ToolResultMessage, "content" | "details" | "isError">,
): void {
	const call: AssistantMessage = {
		role: "assistant",
		api: "openai-completions",
		provider: "p",
		model: "worker",
		stopReason: "toolUse",
		usage: USAGE,
		timestamp: 1_700_000_000_000,
		content: [{ type: "toolCall", id, name: "bash", arguments: { command } }],
	};
	const message: ToolResultMessage = { role: "toolResult", toolCallId: id, toolName: "bash", timestamp: 1_700_000_000_001, ...result };
	manager.appendMessage(call);
	manager.appendMessage(message);
}

function background(manager: SessionManager): void {
	callTool(manager, CALL_ID, "python3 acceptance.py", {
		content: [{ type: "text", text: PLACEHOLDER }],
		details: { async: { state: "running", jobId: "python3-2" } },
		isError: false,
	});
}

function settle(manager: SessionManager, state: "completed" | "failed", text: string): void {
	const data: JobResultData = {
		toolCallId: CALL_ID,
		toolName: "bash",
		result: { content: [{ type: "text", text }], details: { async: { state, jobId: "python3-2" } } },
	};
	manager.appendCustomEntry(JOB_RESULT_CUSTOM_TYPE, data);
}

function yieldOn(manager: SessionManager): () => Promise<{ block?: boolean; reason?: string } | undefined> {
	let toolCall: ToolCallHandler | undefined;
	const pi = {
		on: (event: string, handler: ToolCallHandler) => {
			if (event === "tool_call") toolCall = handler;
		},
		events: { emit: () => {} },
		logger: { info: () => {}, warn: () => {} },
	} as unknown as ExtensionAPI;
	taskCompletionJudge(pi);
	const handler = toolCall;
	if (!handler) throw new Error("task-completion-judge did not register a tool_call handler");

	const sessionFile = `/tmp/completion-judge-async-result-${crypto.randomUUID()}.jsonl`;
	AgentRegistry.global().register({
		id: "Worker-1",
		displayName: "task:mid",
		kind: "sub",
		status: "running",
		sessionFile,
		session: {} as never,
	});
	const ctx = {
		agent: { kind: "sub", id: "Worker-1", name: "task:mid", depth: 2 },
		getSystemPrompt: () => ["System prompt"],
		sessionManager: {
			getSessionFile: () => sessionFile,
			getCwd: () => "/repo",
			getBranch: () => manager.getBranch(),
		},
	} as unknown as ExtensionContext;
	return () => handler({ toolName: "yield", toolCallId: "y-1", input: { data: { report: "PIDs 33986/34066, EXIT=0" } } }, ctx);
}

describe("task-completion-judge background job results", () => {
	beforeEach(() => {
		seenPrompts.length = 0;
	});

	afterEach(() => {
		AgentRegistry.resetGlobalForTests();
	});

	test("a backgrounded call's completed job result reaches the judge in place of its placeholder", async () => {
		const manager = newSession();
		background(manager);
		settle(manager, "completed", JOB_OUTPUT);

		await yieldOn(manager)();

		expect(seenPrompts[0]).toContain(`<call n="1" tool="bash" status="ok">`);
		expect(seenPrompts[0]).toContain(JOB_OUTPUT);
		expect(seenPrompts[0]).not.toContain("backgrounded as python3-2");
	});

	test("a background job that failed reaches the judge as an error", async () => {
		const manager = newSession();
		background(manager);
		settle(manager, "failed", "Traceback: acceptance.py exited 1");

		await yieldOn(manager)();

		expect(seenPrompts[0]).toContain(`<call n="1" tool="bash" status="error">`);
		expect(seenPrompts[0]).toContain("Traceback: acceptance.py exited 1");
	});

	test("a backgrounded call without a job result still shows the judge only its placeholder", async () => {
		const manager = newSession();
		background(manager);

		await yieldOn(manager)();

		expect(seenPrompts[0]).toContain(`<call n="1" tool="bash" status="ok">`);
		expect(seenPrompts[0]).toContain(PLACEHOLDER);
		expect(seenPrompts[0]).not.toContain("EXIT=0\n");
	});

	test("synchronous tool results reach the judge unchanged", async () => {
		const manager = newSession();
		callTool(manager, "tc-ok", "bunx tsc --noEmit", { content: [{ type: "text", text: "EXIT=0 tsc clean" }], isError: false });
		callTool(manager, "tc-err", "cat missing.txt", { content: [{ type: "text", text: "cat: missing.txt: No such file" }], isError: true });

		await yieldOn(manager)();

		expect(seenPrompts[0]).toContain(`<call n="1" tool="bash" status="ok">`);
		expect(seenPrompts[0]).toContain("<result>EXIT=0 tsc clean</result>");
		expect(seenPrompts[0]).toContain(`<call n="2" tool="bash" status="error">`);
		expect(seenPrompts[0]).toContain("<result>cat: missing.txt: No such file</result>");
	});
});
