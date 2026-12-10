import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { type CompletionJudgePorts, installTaskCompletionJudge } from "../extensions/task-completion-judge/index.ts";

import { stubExtensionContext } from "../omomp-shared/host-stub.ts";
import { assistantToolCall, loadExtension, toolResult } from "./extension-harness.ts";

const sessionsDir = mkdtempSync(join(tmpdir(), "completion-judge-session-init-"));
afterAll(() => rmSync(sessionsDir, { recursive: true, force: true }));

const seenPrompts: string[] = [];

const ports: CompletionJudgePorts = {
	complete: async (_ctx, _roles, prompt) => {
		seenPrompts.push(prompt);
		return { kind: "text", text: "DONE\nVerified." };
	},
	declaresJudge: () => Promise.resolve(true),
};

const AUDIT_TASK = "Audit skills/ssot/scripts/src/replay.ts for every stateVar use and report path:line findings.";
const OTHER_TASK = "Summarise the open issues in the tracker.";

function startTask(manager: SessionManager, task: string): void {
	manager.appendSessionInit({ systemPrompt: ["System prompt"], task, tools: ["bash", "read", "yield"] });
}

function runTool(manager: SessionManager, id: string, name: string, command: string, output: string): void {
	manager.appendMessage(assistantToolCall(id, name, { command }));
	manager.appendMessage(toolResult(id, name, output));
}

async function yieldOn(sessionManager: SessionManager) {
	const loaded = await loadExtension((api) => installTaskCompletionJudge(api, ports));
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
	return loaded.toolCall(
		{ type: "tool_call", toolName: "yield", toolCallId: "y-1", input: { data: { report: "replay.ts:398 stateVar" } } },
		ctx,
	);
}

describe("task-completion-judge task boundary", () => {
	beforeEach(() => {
		seenPrompts.length = 0;
	});

	afterEach(() => {
		AgentRegistry.resetGlobalForTests();
	});

	test("tool calls made before the host re-records the same task's session_init reach the judge", async () => {
		const manager = SessionManager.create("/repo", sessionsDir);
		startTask(manager, AUDIT_TASK);
		startTask(manager, AUDIT_TASK);
		for (let n = 1; n <= 11; n++) {
			const name = n % 4 === 3 ? "read" : "bash";
			runTool(manager, `tc-${n}`, name, `step ${n}`, `output of step ${n}`);
		}
		startTask(manager, AUDIT_TASK);

		await yieldOn(manager);

		expect(seenPrompts[0]).toContain('<tool-calls shown="11" total="11">');
		expect(seenPrompts[0]?.match(/tool="read"/g)).toHaveLength(3);
		expect(seenPrompts[0]?.match(/tool="bash"/g)).toHaveLength(8);
		expect(seenPrompts[0]).toContain("output of step 1");
		expect(seenPrompts[0]).toContain("output of step 11");
	});

	test("every repeated session_init of the same task keeps the calls between them in the audit", async () => {
		const manager = SessionManager.create("/repo", sessionsDir);
		startTask(manager, AUDIT_TASK);
		runTool(manager, "tc-1", "read", "replay.ts", "output before the first repeat");
		startTask(manager, AUDIT_TASK);
		runTool(manager, "tc-2", "bash", "rg stateVar", "output between the repeats");
		startTask(manager, AUDIT_TASK);

		await yieldOn(manager);

		expect(seenPrompts[0]).toContain('<tool-calls shown="2" total="2">');
		expect(seenPrompts[0]).toContain("output before the first repeat");
		expect(seenPrompts[0]).toContain("output between the repeats");
	});

	test("a session_init with a different task starts a new audit scope", async () => {
		const manager = SessionManager.create("/repo", sessionsDir);
		startTask(manager, OTHER_TASK);
		runTool(manager, "tc-1", "bash", "gh issue list", "output of the earlier task");
		startTask(manager, AUDIT_TASK);
		runTool(manager, "tc-2", "read", "replay.ts", "output of the current task");
		startTask(manager, AUDIT_TASK);

		await yieldOn(manager);

		expect(seenPrompts[0]).toContain(`<assignment>\n${AUDIT_TASK}\n</assignment>`);
		expect(seenPrompts[0]).toContain('<tool-calls shown="1" total="1">');
		expect(seenPrompts[0]).toContain("output of the current task");
		expect(seenPrompts[0]).not.toContain("output of the earlier task");
	});

	test("a lone session_init followed directly by the yield shows the judge no tool calls", async () => {
		const manager = SessionManager.create("/repo", sessionsDir);
		startTask(manager, AUDIT_TASK);

		await yieldOn(manager);

		expect(seenPrompts[0]).toContain('<tool-calls shown="0" total="0">');
	});
});
