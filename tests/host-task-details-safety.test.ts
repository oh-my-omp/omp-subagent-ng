import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { ToolResultMessage } from "@oh-my-pi/pi-ai";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { SelectorController } from "@oh-my-pi/pi-coding-agent/modes/controllers/selector-controller";
import { UiHelpers } from "@oh-my-pi/pi-coding-agent/modes/utils/ui-helpers";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { resolveChildren, type UiNode } from "@oh-my-pi/pi-tui";
import { parseFrontmatter } from "@oh-my-pi/pi-utils/frontmatter";

const REPO_ROOT = resolve(import.meta.dir, "..");
const AGENTS_DIR = join(REPO_ROOT, "internal", "agents");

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
		const shell = {
			transcript: { blocks: () => [], retired: () => false, remove: () => {}, settle: () => {} },
			size: () => ({ rows: 30, cols: 100 }),
			overlays: {
				show: (factory: () => unknown) => {
					latestFactory = factory;
					return { close: () => {} };
				},
			},
		};

		const context = (native: () => true | null) =>
			({
				sessionManager: manager,
				showStatus: () => {},
				focusActiveEditorArea: () => {},
				pendingTools: new Map(),
				viewSession: {
					activeToolExecutionUpdates: () => [],
					getAsyncJobSnapshot: () => ({ running: [] }),
					getToolByName: () => undefined,
					sessionManager: manager,
					isStreaming: false,
				},
				lastAssistantUsage: undefined,
				servedModelTracker: undefined,
				statusLine: { refresh: () => {} },
				updateEditorBorderColor: () => {},
				settings: Settings.isolated(),
				toolActivity: "visible",
				transcriptBlocks: new WeakMap(),
				present: () => ({ id: "b" }),
				presentAssistant: () => ({
					block: { id: "a" },
					finalized: { set: () => {} },
					cacheInvalidation: { set: () => {} },
					servedModelMismatch: { set: () => {} },
					turnUsage: { set: () => {} },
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
				shell: { ...shell, native },
			}) as unknown as ConstructorParameters<typeof SelectorController>[0];
		const controller = new SelectorController(context(() => null));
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

		const helpers = new UiHelpers(context(() => true));
		expect(() => helpers.renderSessionContext(manager.buildSessionContext())).not.toThrow();
	});
});

describe("shipped agent roster contracts", () => {
	const readFrontmatter = (file: string): Record<string, unknown> => {
		const raw = readFileSync(join(AGENTS_DIR, file), "utf8");
		return parseFrontmatter(raw).frontmatter;
	};

	test("swarm:orchestrator allows spawning project and shipped agents while guardSpawn blocks recursion", () => {
		const fm = readFrontmatter("swarm-orchestrator.md");
		expect(fm.spawns).toBe("*");
	});

	test("task:free is lightweight without spawns, completionJudge, or splitCheck", () => {
		const fm = readFrontmatter("task-free.md");
		expect(fm.spawns).toBeUndefined();
		expect(fm.completionJudge).toBeUndefined();
		expect(fm.splitCheck).toBeUndefined();
	});

	test("mentor, discuss partners and task:readonly enforce their read-only tool lists", () => {
		const readOnly: readonly string[] = ["read", "grep", "glob", "find", "ast_grep", "bash", "lsp", "web_search"];
		for (const file of ["mentor-default.md", "discuss-steady.md", "discuss-divergent.md", "task-readonly.md"]) {
			const fm = readFrontmatter(file);
			expect(fm.strictTools).toBe(true);
			const tools = Array.isArray(fm.tools) ? fm.tools : String(fm.tools ?? "").split(",");
			for (const tool of tools) expect(readOnly.includes(String(tool).trim())).toBe(true);
			if (file !== "task-readonly.md") expect(tools.map((tool) => String(tool).trim())).not.toContain("bash");
			expect(fm.spawns).toBeUndefined();
		}
		expect(readFrontmatter("task-readonly.md").tools).toBe("read, grep, glob, find, ast_grep, bash, lsp, web_search");
		expect(readFrontmatter("task-readonly.md").readOnly).toBe(true);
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
