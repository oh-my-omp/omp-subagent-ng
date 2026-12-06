import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { ToolResultMessage } from "@oh-my-pi/pi-ai";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { SelectorController } from "@oh-my-pi/pi-coding-agent/modes/controllers/selector-controller";
import { type ReplayTarget, UiHelpers } from "@oh-my-pi/pi-coding-agent/modes/utils/ui-helpers";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { resolveChildren, type UiNode } from "@oh-my-pi/pi-tui";
import { parseFrontmatter } from "@oh-my-pi/pi-utils/frontmatter";

const REPO_ROOT = resolve(import.meta.dir, "..");
const AGENTS_DIR = join(REPO_ROOT, "agents");

function taskResult(id: string, details: unknown): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: id,
		toolName: "task",
		content: [{ type: "text", text: "task outcome" }],
		details,
		isError: true,
		timestamp: 1_700_000_000_000,
	};
}

describe("host native safety for non-snapshot task tool details", () => {
	test("SelectorController /rewind, /copy, and UiHelpers handle blocked and synthetic task results without monkey-patching", async () => {
		await Settings.init({ inMemory: true });
		const zeroUsage = {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		};
		const manager = SessionManager.inMemory("/tmp/host-task-safety");
		const u1 = manager.appendMessage({ role: "user", content: "first prompt", timestamp: 100 });
		manager.appendMessage({
			role: "assistant",
			api: "openai-completions",
			provider: "dummy",
			model: "test-model",
			stopReason: "toolUse",
			usage: zeroUsage,
			timestamp: 200,
			content: [
				{ type: "toolCall", id: "tc-blocked", name: "task", arguments: { task: "a", solutionSpace: "narrow" } },
				{ type: "toolCall", id: "tc-skipped", name: "task", arguments: { task: "b", solutionSpace: "narrow" } },
			],
		});
		manager.appendMessage(taskResult("tc-blocked", {}));
		manager.appendMessage(taskResult("tc-skipped", { __synthetic: true, source: "interrupt_skipped" }));

		manager.branch(u1);
		manager.appendMessage({
			role: "assistant",
			api: "openai-completions",
			provider: "dummy",
			model: "test-model",
			stopReason: "toolUse",
			usage: zeroUsage,
			timestamp: 300,
			content: [
				{ type: "toolCall", id: "tc-err", name: "task", arguments: { task: "c", solutionSpace: "narrow" } },
				{ type: "toolCall", id: "tc-abort", name: "task", arguments: { task: "d", solutionSpace: "narrow" } },
			],
		});
		manager.appendMessage(taskResult("tc-err", { __synthetic: true, source: "assistant_stop_error" }));
		manager.appendMessage(taskResult("tc-abort", { __synthetic: true, source: "assistant_stop_aborted" }));

		let latestFactory: (() => unknown) | undefined;
		const controller = new SelectorController({
			sessionManager: manager,
			viewSession: { sessionManager: manager },
			shell: {
				native: () => null,
				size: () => ({ rows: 30, cols: 100 }),
				overlays: {
					show: (factory: () => unknown) => {
						latestFactory = factory;
						return { close: () => {} };
					},
				},
			},
			showStatus: () => {},
			focusActiveEditorArea: () => {},
		} as unknown as ConstructorParameters<typeof SelectorController>[0]);

		await controller.showUserMessageSelector();
		const rewindRoot = resolveChildren(latestFactory?.() as Parameters<typeof resolveChildren>[0])();
		const rewindBar = (rewindRoot[0]?.children() ?? [])[0] as UiNode | undefined;
		const rawRewindTerm = ((rewindBar?.props() ?? {}) as { term?: unknown }).term;
		const rewindTerm = (typeof rawRewindTerm === "function" ? rawRewindTerm() : rawRewindTerm) as
			| { turns: Array<{ blocks: UiNode[] }> }
			| undefined;
		expect(rewindTerm?.turns.length).toBeGreaterThan(0);
		for (const turn of rewindTerm?.turns ?? []) {
			for (const block of turn.blocks) expect(() => block.props()).not.toThrow();
		}

		await controller.showCopySelector();
		const copyRoot = resolveChildren(latestFactory?.() as Parameters<typeof resolveChildren>[0])();
		const copyPicker = (copyRoot[0]?.children() ?? [])[0] as UiNode | undefined;
		const rawCopyTerm = ((copyPicker?.props() ?? {}) as { term?: unknown }).term;
		const copyTerm = (typeof rawCopyTerm === "function" ? rawCopyTerm() : rawCopyTerm) as
			| { turns: Array<{ blocks: UiNode[] }> }
			| undefined;
		expect(copyTerm?.turns.length).toBeGreaterThan(0);
		for (const turn of copyTerm?.turns ?? []) {
			for (const block of turn.blocks) expect(() => block.props()).not.toThrow();
		}

		const target = {
			pendingTools: new Map(),
			viewSession: {
				activeToolExecutionUpdates: () => [],
				getAsyncJobSnapshot: () => ({ running: [] }),
				getToolByName: () => undefined,
				sessionManager: { getCwd: () => "/tmp", getConversationTip: () => undefined, getEntries: () => [] },
				isStreaming: false,
			},
			lastAssistantUsage: undefined,
			servedModelTracker: undefined,
			statusLine: { refresh: () => {} },
			updateEditorBorderColor: () => {},
			settings: Settings.isolated(),
			hideToolActivity: false,
			transcriptBlocks: new WeakMap(),
			present: () => ({ id: "b" }),
			presentAssistant: () => ({
				block: { id: "a" },
				finalized: { set: () => {} },
				cacheInvalidation: { set: () => {} },
				servedModelMismatch: { set: () => {} },
				turnStats: { set: () => {} },
				suppressedError: { set: () => {} },
			}),
			presentMessage: () => ({ id: "m" }),
			presentToolCall: (call: { id: string }) => ({
				updateResult: () => {},
				seal: () => {},
				parkAsBackground: () => {},
				block: { id: call.id },
			}),
			presentReadGroup: () => ({ seal: () => {} }),
			presentExecRun: () => {},
			presentFileChanges: () => {},
			shell: {
				native: () => true,
				transcript: { blocks: () => [], retired: () => false, remove: () => {}, settle: () => {} },
			},
		} as unknown as ReplayTarget;
		const helpers = new UiHelpers(target as never);
		expect(() => helpers.renderSessionContext(manager.buildSessionContext())).not.toThrow();
	});
});

describe("shipped agent roster contracts", () => {
	const readFrontmatter = (file: string): Record<string, unknown> => {
		const raw = readFileSync(join(AGENTS_DIR, file), "utf8");
		return parseFrontmatter(raw).frontmatter;
	};

	test("swarm:orchestrator uses an explicit spawns allowlist starting with task:mid", () => {
		const fm = readFrontmatter("swarm-orchestrator.md");
		expect(typeof fm.spawns).toBe("string");
		const list = String(fm.spawns)
			.split(",")
			.map((entry) => entry.trim());
		expect(list[0]).toBe("task:mid");
		expect(list).not.toContain("*");
		for (const required of ["task:low", "task:free", "task:high", "fork:self", "flow:worker", "flow:scout"]) {
			expect(list).toContain(required);
		}
	});

	test("task:free is lightweight without spawns, completionJudge, or splitCheck", () => {
		const fm = readFrontmatter("task-free.md");
		expect(fm.spawns).toBeUndefined();
		expect(fm.completionJudge).toBeUndefined();
		expect(fm.splitCheck).toBeUndefined();
	});

	test("task:low and task:mid retain mentor spawns, completionJudge, and splitCheck", () => {
		for (const file of ["task-low.md", "task-mid.md"]) {
			const fm = readFrontmatter(file);
			expect(fm.spawns).toBe("mentor:default");
			expect(fm.completionJudge).toBe(true);
			expect(fm.splitCheck).toBe(true);
		}
	});
});
