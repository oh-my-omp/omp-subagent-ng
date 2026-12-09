import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import type { AssistantMessage, ToolResultMessage } from "@oh-my-pi/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";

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

const AUDIT_TASK = "Audit skills/ssot/scripts/src/replay.ts for every stateVar use and report path:line findings.";
const OTHER_TASK = "Summarise the open issues in the tracker.";

function startTask(manager: SessionManager, task: string): void {
	manager.appendSessionInit({ systemPrompt: ["System prompt"], task, tools: ["bash", "read", "yield"] });
}

function runTool(manager: SessionManager, id: string, name: string, command: string, output: string): void {
	const call: AssistantMessage = {
		role: "assistant",
		api: "openai-completions",
		provider: "p",
		model: "worker",
		stopReason: "toolUse",
		usage: USAGE,
		timestamp: 1_700_000_000_000,
		content: [{ type: "toolCall", id, name, arguments: { command } }],
	};
	const result: ToolResultMessage = {
		role: "toolResult",
		toolCallId: id,
		toolName: name,
		content: [{ type: "text", text: output }],
		isError: false,
		timestamp: 1_700_000_000_001,
	};
	manager.appendMessage(call);
	manager.appendMessage(result);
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

	const sessionFile = `/tmp/completion-judge-session-init-${crypto.randomUUID()}.jsonl`;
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
			getBranch: () => manager.getBranch(),
		},
	} as unknown as ExtensionContext;
	return () => handler({ toolName: "yield", toolCallId: "y-1", input: { data: { report: "replay.ts:398 stateVar" } } }, ctx);
}

describe("task-completion-judge task boundary", () => {
	beforeEach(() => {
		seenPrompts.length = 0;
	});

	afterEach(() => {
		AgentRegistry.resetGlobalForTests();
	});

	test("tool calls made before the host re-records the same task's session_init reach the judge", async () => {
		const manager = SessionManager.inMemory("/repo");
		startTask(manager, AUDIT_TASK);
		startTask(manager, AUDIT_TASK);
		for (let n = 1; n <= 11; n++) {
			const name = n % 4 === 3 ? "read" : "bash";
			runTool(manager, `tc-${n}`, name, `step ${n}`, `output of step ${n}`);
		}
		startTask(manager, AUDIT_TASK);

		await yieldOn(manager)();

		expect(seenPrompts[0]).toContain('<tool-calls shown="11" total="11">');
		expect(seenPrompts[0]?.match(/tool="read"/g)).toHaveLength(3);
		expect(seenPrompts[0]?.match(/tool="bash"/g)).toHaveLength(8);
		expect(seenPrompts[0]).toContain("output of step 1");
		expect(seenPrompts[0]).toContain("output of step 11");
	});

	test("every repeated session_init of the same task keeps the calls between them in the audit", async () => {
		const manager = SessionManager.inMemory("/repo");
		startTask(manager, AUDIT_TASK);
		runTool(manager, "tc-1", "read", "replay.ts", "output before the first repeat");
		startTask(manager, AUDIT_TASK);
		runTool(manager, "tc-2", "bash", "rg stateVar", "output between the repeats");
		startTask(manager, AUDIT_TASK);

		await yieldOn(manager)();

		expect(seenPrompts[0]).toContain('<tool-calls shown="2" total="2">');
		expect(seenPrompts[0]).toContain("output before the first repeat");
		expect(seenPrompts[0]).toContain("output between the repeats");
	});

	test("a session_init with a different task starts a new audit scope", async () => {
		const manager = SessionManager.inMemory("/repo");
		startTask(manager, OTHER_TASK);
		runTool(manager, "tc-1", "bash", "gh issue list", "output of the earlier task");
		startTask(manager, AUDIT_TASK);
		runTool(manager, "tc-2", "read", "replay.ts", "output of the current task");
		startTask(manager, AUDIT_TASK);

		await yieldOn(manager)();

		expect(seenPrompts[0]).toContain(`<assignment>\n${AUDIT_TASK}\n</assignment>`);
		expect(seenPrompts[0]).toContain('<tool-calls shown="1" total="1">');
		expect(seenPrompts[0]).toContain("output of the current task");
		expect(seenPrompts[0]).not.toContain("output of the earlier task");
	});

	test("a lone session_init followed directly by the yield shows the judge no tool calls", async () => {
		const manager = SessionManager.inMemory("/repo");
		startTask(manager, AUDIT_TASK);

		await yieldOn(manager)();

		expect(seenPrompts[0]).toContain('<tool-calls shown="0" total="0">');
	});
});
