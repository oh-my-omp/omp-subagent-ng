import { afterAll, afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { CompactionSummaryMessage } from "@oh-my-pi/pi-agent-core/compaction/messages";
import type { Api, Model } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSessionHandle, AgentViewSession } from "@oh-my-pi/pi-coding-agent/session/agent-session-handle";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	finishInquiry,
	GRACE_MS,
	PROGRESS_TYPE,
	type Reply,
	registerSubagentProgress,
	type Subagent,
	startInquiry,
	withProgress,
} from "../extensions/fork-task/subagent-progress.ts";
import { type FileOpsPruneReport, getSharedCompactCoordinator } from "../omomp-shared/compact-handoff.ts";
import { stubExtensionApi, stubExtensionContext } from "../omomp-shared/host-stub.ts";
import { allowlist, assistantToolCall, hostSessions, loadExtension, MAIN_AGENT, toolResult } from "./extension-harness.ts";

const LISTED = getBundledModel("anthropic", "claude-haiku-4-5");
const UNLISTED = getBundledModel("anthropic", "claude-sonnet-4-5");
const sessions = hostSessions();
afterAll(async () => {
	await sessions.disposeAll();
	sessions.close();
});

function registerRoot(): void {
	AgentRegistry.global().register({
		id: "root-agent",
		displayName: "Main",
		kind: "main",
		status: "running",
		session: sessions.create({ settings: Settings.isolated(allowlist(`${LISTED.provider}/${LISTED.id}`)) }),
		sessionFile: null,
	});
}

type Probe = {
	readonly subagent: Subagent;
	readonly reply: (text?: string) => void;
	readonly fail: (error: Error) => void;
	readonly signal: () => AbortSignal | undefined;
};

function probe(id: string): Probe {
	const answer = Promise.withResolvers<string>();
	let seen: AbortSignal | undefined;
	return {
		subagent: {
			id,
			ask: (signal) => {
				seen = signal;
				return answer.promise;
			},
		},
		reply: (text = `${id} report`) => answer.resolve(text),
		fail: (error) => answer.reject(error),
		signal: () => seen,
	};
}

type Tracked = { readonly promise: Promise<Reply[]>; readonly settled: () => boolean };

function track(promise: Promise<Reply[]>): Tracked {
	let done = false;
	void promise.then(() => {
		done = true;
	});
	return { promise, settled: () => done };
}

async function flush(): Promise<void> {
	for (let round = 0; round < 5; round++) await Promise.resolve();
}

describe("subagent progress collection", () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	test("replies that arrived before the summary return at once, in subagent order", async () => {
		const a = probe("A");
		const b = probe("B");
		const inquiry = startInquiry([b.subagent, a.subagent]);
		a.reply();
		b.reply();
		const finished = track(finishInquiry(inquiry, GRACE_MS));
		await flush();
		expect(finished.settled()).toBe(true);
		expect(await finished.promise).toEqual([
			{ id: "B", text: "B report" },
			{ id: "A", text: "A report" },
		]);
	});

	test("the collection waits for a slow reply and keeps it when it lands inside the grace", async () => {
		const slow = probe("Slow");
		const finished = track(finishInquiry(startInquiry([slow.subagent]), GRACE_MS));
		vi.advanceTimersByTime(GRACE_MS - 1);
		await flush();
		expect(finished.settled()).toBe(false);
		slow.reply();
		expect(await finished.promise).toEqual([{ id: "Slow", text: "Slow report" }]);
		expect(slow.signal()?.aborted).toBe(true);
	});

	test("a subagent still silent when the grace ends is aborted and left out", async () => {
		const quick = probe("Quick");
		const stuck = probe("Stuck");
		const finished = track(finishInquiry(startInquiry([quick.subagent, stuck.subagent]), GRACE_MS));
		quick.reply();
		await flush();
		expect(finished.settled()).toBe(false);
		vi.advanceTimersByTime(GRACE_MS);
		expect(await finished.promise).toEqual([{ id: "Quick", text: "Quick report" }]);
		expect(stuck.signal()?.aborted).toBe(true);
		stuck.reply("too late");
		await flush();
		expect(vi.getTimerCount()).toBe(0);
	});

	test("no reply within the grace yields nothing to inject", async () => {
		const stuck = probe("Stuck");
		const finished = finishInquiry(startInquiry([stuck.subagent]), GRACE_MS);
		vi.advanceTimersByTime(GRACE_MS);
		expect(await finished).toEqual([]);
	});

	test("a failed ask and a blank reply are left out", async () => {
		const broken = probe("Broken");
		const blank = probe("Blank");
		const ok = probe("Ok");
		const inquiry = startInquiry([broken.subagent, blank.subagent, ok.subagent]);
		broken.fail(new Error("Active model changed during ephemeral turn; retry."));
		blank.reply("  \n ");
		ok.reply();
		expect(await finishInquiry(inquiry, GRACE_MS)).toEqual([{ id: "Ok", text: "Ok report" }]);
		expect(vi.getTimerCount()).toBe(0);
	});
});

describe("subagent progress placement", () => {
	const user = (text: string): AgentMessage => ({ role: "user", content: text, timestamp: 1 });
	const summary = (text: string, timestamp: number): CompactionSummaryMessage => ({
		role: "compactionSummary",
		summary: text,
		tokensBefore: 10,
		timestamp,
	});

	test("the block sits right after the latest compaction summary", () => {
		const placed = withProgress([summary("old", 1), user("a"), summary("new", 2), user("b")], "<subagent-progress>x</subagent-progress>");
		expect(placed.map((message) => message.role)).toEqual(["compactionSummary", "user", "compactionSummary", "custom", "user"]);
		const block = placed[3];
		expect(block?.role === "custom" && block.customType === PROGRESS_TYPE ? block.content : undefined).toBe(
			"<subagent-progress>x</subagent-progress>",
		);
	});

	test("splices after the assistant + toolResult fold boundary for anthropicCompaction summaries", () => {
		const anthropicSummary: CompactionSummaryMessage = {
			...summary("native", 2),
			providerPayload: { type: "anthropicCompaction", provider: "anthropic", content: "opaque" },
		};
		const assistantTurn = assistantToolCall("call-1", "read", { path: "a.ts" }, 3);

		const placed = withProgress(
			[
				summary("old", 1),
				user("a"),
				anthropicSummary,
				assistantTurn,
				toolResult("call-1", "read", "ok", 4),
				toolResult("call-2", "read", "ok", 5),
				user("b"),
			],
			"<subagent-progress>fold-safe</subagent-progress>",
		);
		expect(placed.map((message) => message.role)).toEqual([
			"compactionSummary",
			"user",
			"compactionSummary",
			"assistant",
			"toolResult",
			"toolResult",
			"custom",
			"user",
		]);
		const block = placed[6];
		expect(block?.role === "custom" && block.customType === PROGRESS_TYPE ? block.content : undefined).toBe(
			"<subagent-progress>fold-safe</subagent-progress>",
		);
	});
});

const EMPTY_PRUNE_REPORT: FileOpsPruneReport = {
	totalInputPaths: 0,
	strippedQueryCount: 0,
	filteredNoiseCount: 0,
	keptUniqueCandidateCount: 0,
	selectedCount: 0,
	repoSourcePathsSelected: [],
	selectedPaths: [],
};

function rootContext() {
	return stubExtensionContext({ agent: { ...MAIN_AGENT, id: "root-agent" }, sessionManager: SessionManager.inMemory("/repo") });
}
function progressSession(
	runStartedAt: number | undefined,
	reply: () => string,
	model: Model<Api> = LISTED,
): AgentSessionHandle & Pick<AgentViewSession, "activeToolExecutionUpdates" | "runEphemeralTurn"> {
	const sessionManager = SessionManager.inMemory("/repo");
	const unexpected = (): never => {
		throw new Error("unexpected progress session operation");
	};
	return {
		instanceKey: `worker:${sessionManager.getSessionId()}`,
		sessionManager,
		agent: { isPaused: false, state: { messages: [], streamMessage: null, pendingToolCalls: new Set() } },
		isStreaming: runStartedAt !== undefined,
		runStartedAt,
		ircWakesPending: false,
		hasPendingWake: false,
		messages: [],
		sessionFile: undefined,
		model,
		thinkingLevel: undefined,
		servingModel: undefined,
		effectiveExtensionRoots: { explicit: [], configured: [], configuredLevel: "project", mode: "explicit-only" },
		hindsightActive: false,
		subscribe: unexpected,
		subscribeRunState: unexpected,
		getSessionStats: unexpected,
		getAdvisorStatusOverview: unexpected,
		getSessionAgents: unexpected,
		hasQueuedIrcFrom: unexpected,
		hasIrcInterrupts: unexpected,
		emitIrcRelayObservation: unexpected,
		deliverIrcMessage: unexpected,
		waitForIrcReplies: unexpected,
		prompt: unexpected,
		steer: unexpected,
		abort: unexpected,
		applyAgentModelChange: unexpected,
		setWorkPoolYieldItems: unexpected,
		dispose: unexpected,
		inheritableContext: unexpected,
		reloadContext: unexpected,
		renderTranscript: unexpected,
		activeToolExecutionUpdates: () => [],
		runEphemeralTurn: async () => {
			const replyText = reply();
			return {
				replyText,
				messages: [],
				assistantMessage: {
					role: "assistant",
					provider: "anthropic",
					api: "anthropic-messages",
					model: "claude-sonnet-4-5",
					stopReason: "stop",
					content: [{ type: "text", text: replyText }],
					timestamp: 0,
					usage: {
						input: 0,
						output: 0,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 0,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
				},
			};
		},
	};
}

describe("registerSubagentProgress compact handoff", () => {
	beforeEach(registerRoot);
	afterEach(() => {
		AgentRegistry.resetGlobalForTests();
	});

	test("registers omp-subagent-ng in the shared compact coordinator and emits an empty-state claim when no live subagents exist", async () => {
		const coordinator = getSharedCompactCoordinator();
		await loadExtension((pi) => registerSubagentProgress(pi, () => {}));
		expect(coordinator.listPluginIds()).toContain("omp-subagent-ng");

		const snapshot = coordinator.prepareSnapshot(
			{
				cwd: "/repo",
				branchEntries: [],
				messagesToSummarize: [],
				extensionCtx: rootContext(),
			},
			EMPTY_PRUNE_REPORT,
		);

		expect(snapshot.inactiveStatefulPluginIds).toContain("omp-subagent-ng");
		expect(snapshot.activeHandoffs.some((h) => h.pluginId === "omp-subagent-ng")).toBe(false);
		const emptyClaimLine = snapshot.compactingResult.context?.find((line) => line.startsWith("harness-provided [omp-subagent-ng]"));
		expect(emptyClaimLine).toBeDefined();
		expect(emptyClaimLine).toContain("zero in-flight subagents");
		expect(emptyClaimLine).not.toContain("\n");
	});

	test("captures live subagents and emits a plugin-managed claim + injection spec", async () => {
		const coordinator = getSharedCompactCoordinator();
		await loadExtension((pi) => registerSubagentProgress(pi, () => {}));

		const mockSession = progressSession(Date.now(), () => "working");

		AgentRegistry.global().register({
			id: "Worker-1",
			displayName: "Worker-1",
			kind: "sub",
			parentId: "root-agent",
			status: "running",
			session: mockSession,
			sessionFile: null,
		});

		const snapshot = coordinator.prepareSnapshot(
			{
				cwd: "/repo",
				branchEntries: [],
				messagesToSummarize: [],
				extensionCtx: rootContext(),
			},
			EMPTY_PRUNE_REPORT,
		);

		const handoff = snapshot.activeHandoffs.find((h) => h.pluginId === "omp-subagent-ng");
		expect(handoff).toBeDefined();
		expect(handoff?.claim).toContain("Worker-1");
		expect(handoff?.claim).toContain("<subagent-progress>");
		expect(handoff?.injection).toEqual({ source: PROGRESS_TYPE, delivery: "plugin-managed" });
	});

	test("a running subagent on an unlisted model is reported as running and never sent a question", async () => {
		const asked: string[] = [];
		const loaded = await loadExtension((pi) => registerSubagentProgress(pi, () => {}));
		AgentRegistry.global().register({
			id: "Native-1",
			displayName: "task",
			kind: "sub",
			parentId: "root-agent",
			status: "running",
			session: progressSession(
				Date.now(),
				() => {
					asked.push("Native-1");
					return "working";
				},
				UNLISTED,
			),
			sessionFile: null,
		});
		const ctx = rootContext();
		await loaded.emit({ type: "session.compacting", sessionId: ctx.sessionManager.getSessionId(), messages: [] }, ctx);
		const snapshot = getSharedCompactCoordinator().prepareSnapshot(
			{ cwd: "/repo", branchEntries: [], messagesToSummarize: [], extensionCtx: ctx },
			EMPTY_PRUNE_REPORT,
		);

		expect(asked).toEqual([]);
		expect(snapshot.inactiveStatefulPluginIds).not.toContain("omp-subagent-ng");
		const claim = snapshot.activeHandoffs.find((entry) => entry.pluginId === "omp-subagent-ng")?.claim;
		expect(claim).toContain("still running");
		expect(claim).toContain("Native-1");
	});
});

describe("registerSubagentProgress asks only in-flight subagents", () => {
	beforeEach(registerRoot);
	afterEach(() => {
		AgentRegistry.resetGlobalForTests();
	});

	async function harness() {
		const appended: string[] = [];
		const loaded = await loadExtension((pi) =>
			registerSubagentProgress(
				stubExtensionApi({
					on: pi.on,
					events: pi.events,
					logger: pi.logger,
					appendEntry: (customType) => {
						appended.push(customType);
					},
				}),
				() => {},
			),
		);
		const asked: string[] = [];
		const ctx = rootContext();
		const startCompact = () => loaded.emit({ type: "session.compacting", sessionId: ctx.sessionManager.getSessionId(), messages: [] }, ctx);
		const register = (id: string, parentId: string, state: "running" | "yielded") => {
			const session = progressSession(state === "running" ? Date.now() : undefined, () => {
				asked.push(id);
				return `${id} is still working`;
			});
			const at = Date.now();
			AgentRegistry.global().register({
				id,
				displayName: id,
				kind: "sub",
				parentId,
				status: state === "running" ? "running" : "idle",
				session,
				sessionFile: null,
				lifecycle: state === "running" ? undefined : { responseAt: at, acceptedAt: at, terminalAt: at },
			});
		};
		const compact = async (): Promise<AgentMessage[] | undefined> => {
			const timestamp = new Date().toISOString();
			await loaded.emit(
				{
					type: "session_compact",
					fromExtension: false,
					compactionEntry: {
						type: "compaction",
						id: "compaction-1",
						parentId: null,
						timestamp,
						summary: "s",
						tokensBefore: 10,
						firstKeptEntryId: "kept",
					},
				},
				ctx,
			);
			const summary: AgentMessage = { role: "compactionSummary", summary: "s", tokensBefore: 10, timestamp: Date.parse(timestamp) };
			const [outcome] = await loaded.emit({ type: "context", messages: [summary, { role: "user", content: "next", timestamp: 2 }] }, ctx);
			const result = outcome as { messages: AgentMessage[] } | undefined;
			return result?.messages;
		};
		return { asked, appended, startCompact, register, compact };
	}

	test("a compaction asks running subagents and their running children, never the yielded ones waiting for disposal", async () => {
		const { asked, appended, startCompact, register, compact } = await harness();
		register("Busy", "root-agent", "running");
		register("Busy.Child", "Busy", "running");
		register("Done", "root-agent", "yielded");
		register("Done.Child", "Done", "yielded");

		await startCompact();
		expect(asked).toEqual(["Busy", "Busy.Child"]);

		const messages = await compact();
		expect(appended).toEqual([PROGRESS_TYPE]);
		const block = messages?.find((message) => message.role === "custom" && message.customType === PROGRESS_TYPE);
		const text = block?.role === "custom" && typeof block.content === "string" ? block.content : "";
		expect(text).toContain("### Busy\nBusy is still working");
		expect(text).toContain("### Busy.Child\nBusy.Child is still working");
		expect(text).not.toContain("Done");
	});

	test("with every subagent and grandchild yielded, compaction asks nobody, records nothing and injects nothing", async () => {
		const { asked, appended, startCompact, register, compact } = await harness();
		register("Done", "root-agent", "yielded");
		register("Done.Child", "Done", "yielded");

		const snapshot = getSharedCompactCoordinator().prepareSnapshot(
			{
				cwd: "/repo",
				branchEntries: [],
				messagesToSummarize: [],
				extensionCtx: rootContext(),
			},
			EMPTY_PRUNE_REPORT,
		);
		expect(snapshot.inactiveStatefulPluginIds).toContain("omp-subagent-ng");
		expect(snapshot.activeHandoffs.some((handoff) => handoff.pluginId === "omp-subagent-ng")).toBe(false);

		await startCompact();
		expect(asked).toEqual([]);
		expect(await compact()).toBeUndefined();
		expect(appended).toEqual([]);
	});
});
