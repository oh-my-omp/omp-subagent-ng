import { afterAll, afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { logger } from "@oh-my-pi/pi-utils";
import { type CompletionJudgePorts, installTaskCompletionJudge, type JudgeReply } from "../extensions/task-completion-judge/index.ts";

import { stubExtensionApi, stubExtensionContext } from "../omomp-shared/host-stub.ts";
import { assistantToolCall, loadExtension, type ToolCallOutcome, toolResult } from "./extension-harness.ts";

const sessionsDir = mkdtempSync(join(tmpdir(), "completion-judge-deadline-"));
afterAll(() => rmSync(sessionsDir, { recursive: true, force: true }));

type JudgeCall = { readonly signal: AbortSignal; readonly answer: (text: string) => void };

const judgeCalls: JudgeCall[] = [];
let declaration = Promise.withResolvers<boolean>();

const ports: CompletionJudgePorts = {
	complete: (_ctx, _roles, _prompt, signal) => {
		const reply = Promise.withResolvers<JudgeReply>();
		judgeCalls.push({ signal, answer: (text) => reply.resolve({ kind: "text", text }) });
		return reply.promise;
	},
	declaresJudge: () => declaration.promise,
};

const DEADLINE_MS = 25_000;

type Outcome = ToolCallOutcome | undefined;
type Log = { readonly message: string; readonly fields: Record<string, unknown> };

async function flush(): Promise<void> {
	for (let round = 0; round < 20; round++) await Promise.resolve();
}

function track(promise: Promise<Outcome>): { readonly promise: Promise<Outcome>; readonly settled: () => boolean } {
	let done = false;
	void promise.then(() => {
		done = true;
	});
	return { promise, settled: () => done };
}

async function setup() {
	const logs: Log[] = [];
	const record = (message: string, fields: Record<string, unknown> = {}) => logs.push({ message, fields });
	const loaded = await loadExtension((api) =>
		installTaskCompletionJudge(
			stubExtensionApi({ on: api.on, events: api.events, logger: { ...logger, info: record, warn: record } }),
			ports,
		),
	);
	const sessionManager = SessionManager.create("/repo", sessionsDir);
	sessionManager.appendSessionInit({ systemPrompt: ["System prompt"], task: "Implement feature X and run tests", tools: [] });
	sessionManager.appendMessage(assistantToolCall("tc-1", "bash", { command: "bun test" }));
	sessionManager.appendMessage(toolResult("tc-1", "bash", "12 pass"));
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
	const yieldCall = (id: string) =>
		track(loaded.toolCall({ type: "tool_call", toolName: "yield", toolCallId: id, input: { data: { report: `done ${id}` } } }, ctx));
	const verdicts = () => logs.filter((log) => log.message === "task-completion-judge verdict").map((log) => log.fields);
	return { yieldCall, verdicts };
}

describe("task-completion-judge deadline", () => {
	beforeEach(() => {
		vi.useFakeTimers();
		judgeCalls.length = 0;
		declaration = Promise.withResolvers<boolean>();
	});

	afterEach(() => {
		vi.useRealTimers();
		AgentRegistry.resetGlobalForTests();
	});

	test("a yield whose agent-definition lookup stalls passes at the deadline, before the host's 30 s timeout, without calling the judge", async () => {
		const { yieldCall, verdicts } = await setup();
		const first = yieldCall("y-1");

		vi.advanceTimersByTime(DEADLINE_MS - 1);
		await flush();
		expect(first.settled()).toBe(false);

		vi.advanceTimersByTime(1);
		await flush();
		expect(first.settled()).toBe(true);
		expect(await first.promise).toBeUndefined();

		declaration.resolve(true);
		await flush();
		expect(judgeCalls).toEqual([]);
		expect(verdicts()).toEqual([]);
	});

	test("the deadline aborts the judge request it shares the budget with, and a late reply leaves no verdict or bounce behind", async () => {
		const { yieldCall, verdicts } = await setup();
		const first = yieldCall("y-1");

		const lookupElapsedMs = 20_000;
		vi.advanceTimersByTime(lookupElapsedMs);
		await flush();
		expect(first.settled()).toBe(false);
		expect(judgeCalls).toEqual([]);

		declaration.resolve(true);
		await flush();
		expect(judgeCalls).toHaveLength(1);
		const signal = judgeCalls[0]?.signal;
		expect(signal?.aborted).toBe(false);

		vi.advanceTimersByTime(DEADLINE_MS - lookupElapsedMs - 1);
		await flush();
		expect(first.settled()).toBe(false);
		expect(signal?.aborted).toBe(false);

		vi.advanceTimersByTime(1);
		await flush();
		expect(first.settled()).toBe(true);
		expect(await first.promise).toBeUndefined();
		expect(signal?.aborted).toBe(true);
		expect(signal?.reason).toBeInstanceOf(DOMException);
		expect(signal?.reason).toMatchObject({ name: "TimeoutError" });
		expect(verdicts()).toEqual([expect.objectContaining({ kind: "unknown", why: "deadline", bounced: false })]);

		judgeCalls[0]?.answer("NOT_DONE\nTests were not run.");
		await flush();
		expect(verdicts()).toHaveLength(1);

		const second = yieldCall("y-2");
		await flush();
		expect(judgeCalls).toHaveLength(2);
		judgeCalls[1]?.answer("NOT_DONE\nTests were not run.");
		const outcome = await second.promise;
		expect(outcome?.block).toBe(true);
		expect(verdicts().at(-1)).toMatchObject({ kind: "not_done", bounced: false });
	});

	test("concurrent terminal yields of one session share a single judge call and its verdict", async () => {
		declaration.resolve(true);
		const { yieldCall, verdicts } = await setup();
		const first = yieldCall("y-1");
		const second = yieldCall("y-2");
		await flush();
		expect(judgeCalls).toHaveLength(1);

		judgeCalls[0]?.answer("NOT_DONE\nTests were not run.");
		const [one, two] = await Promise.all([first.promise, second.promise]);
		expect(one?.block).toBe(true);
		expect(two).toEqual(one);
		expect(verdicts()).toHaveLength(1);
		expect(vi.getTimerCount()).toBe(0);
	});
});
