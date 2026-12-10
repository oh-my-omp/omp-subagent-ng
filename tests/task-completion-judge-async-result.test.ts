import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolResultMessage } from "@oh-my-pi/pi-ai";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { JOB_RESULT_CUSTOM_TYPE, type JobResultData } from "@oh-my-pi/pi-coding-agent/session/transcript/tool-execution";
import { type CompletionJudgePorts, installTaskCompletionJudge } from "../extensions/task-completion-judge/index.ts";

import { stubExtensionContext } from "../omomp-shared/host-stub.ts";
import { assistantToolCall, loadExtension, toolResult } from "./extension-harness.ts";

const sessionsDir = mkdtempSync(join(tmpdir(), "completion-judge-async-result-"));
afterAll(() => rmSync(sessionsDir, { recursive: true, force: true }));

const seenPrompts: string[] = [];

const ports: CompletionJudgePorts = {
	complete: async (_ctx, _roles, prompt) => {
		seenPrompts.push(prompt);
		return { kind: "text", text: "DONE\nVerified." };
	},
	declaresJudge: () => Promise.resolve(true),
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
	const manager = SessionManager.create("/repo", sessionsDir);
	manager.appendSessionInit({
		systemPrompt: ["System prompt"],
		task: "Run both acceptance CLIs and report their PIDs and exit codes.",
		tools: ["bash", "yield"],
	});
	return manager;
}

function callTool(manager: SessionManager, id: string, command: string, result: ToolResultMessage): void {
	manager.appendMessage(assistantToolCall(id, "bash", { command }));
	manager.appendMessage(result);
}

function background(manager: SessionManager): void {
	callTool(manager, CALL_ID, "python3 acceptance.py", {
		...toolResult(CALL_ID, "bash", PLACEHOLDER),
		details: { async: { state: "running", jobId: "python3-2" } },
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

async function yieldOn(sessionManager: SessionManager) {
	const loaded = await loadExtension((api) => installTaskCompletionJudge(api, ports));
	AgentRegistry.global().register({
		id: "Worker-1",
		displayName: "task:mid",
		kind: "sub",
		status: "running",
		sessionFile: sessionManager.getSessionFile(),
		session: null,
	});
	const ctx = stubExtensionContext({
		agent: { kind: "sub", id: "Worker-1", name: "task:mid", depth: 2 },
		getSystemPrompt: () => ["System prompt"],
		sessionManager,
	});
	return loaded.toolCall(
		{ type: "tool_call", toolName: "yield", toolCallId: "y-1", input: { data: { report: "PIDs 33986/34066, EXIT=0" } } },
		ctx,
	);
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

		await yieldOn(manager);

		expect(seenPrompts[0]).toContain(`<call n="1" tool="bash" status="ok">`);
		expect(seenPrompts[0]).toContain(JOB_OUTPUT);
		expect(seenPrompts[0]).not.toContain("backgrounded as python3-2");
	});

	test("a background job that failed reaches the judge as an error", async () => {
		const manager = newSession();
		background(manager);
		settle(manager, "failed", "Traceback: acceptance.py exited 1");

		await yieldOn(manager);

		expect(seenPrompts[0]).toContain(`<call n="1" tool="bash" status="error">`);
		expect(seenPrompts[0]).toContain("Traceback: acceptance.py exited 1");
	});

	test("a backgrounded call without a job result still shows the judge only its placeholder", async () => {
		const manager = newSession();
		background(manager);

		await yieldOn(manager);

		expect(seenPrompts[0]).toContain(`<call n="1" tool="bash" status="ok">`);
		expect(seenPrompts[0]).toContain(PLACEHOLDER);
		expect(seenPrompts[0]).not.toContain("EXIT=0\n");
	});

	test("synchronous tool results reach the judge unchanged", async () => {
		const manager = newSession();
		callTool(manager, "tc-ok", "bunx tsc --noEmit", toolResult("tc-ok", "bash", "EXIT=0 tsc clean"));
		callTool(manager, "tc-err", "cat missing.txt", { ...toolResult("tc-err", "bash", "cat: missing.txt: No such file"), isError: true });

		await yieldOn(manager);

		expect(seenPrompts[0]).toContain(`<call n="1" tool="bash" status="ok">`);
		expect(seenPrompts[0]).toContain("<result>EXIT=0 tsc clean</result>");
		expect(seenPrompts[0]).toContain(`<call n="2" tool="bash" status="error">`);
		expect(seenPrompts[0]).toContain("<result>cat: missing.txt: No such file</result>");
	});
});
