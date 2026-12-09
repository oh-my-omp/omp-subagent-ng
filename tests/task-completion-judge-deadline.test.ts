import { afterEach, beforeEach, describe, expect, mock, test, vi } from "bun:test";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";

type JudgeCall = { readonly signal: AbortSignal; readonly answer: (text: string) => void };

const judgeCalls: JudgeCall[] = [];
let declaration = Promise.withResolvers<boolean>();

mock.module("../extensions/_shared/role-chain.ts", () => ({
	completeRoleChain: (
		_ctx: unknown,
		_roles: readonly string[],
		_systemPrompt: string,
		_prompt: string,
		_effort: string,
		signal: AbortSignal,
	) => {
		const reply = Promise.withResolvers<unknown>();
		judgeCalls.push({
			signal,
			answer: (text) =>
				reply.resolve({
					kind: "text",
					text,
					stopReason: "stop",
					model: { role: "default", model: { provider: "p", id: "judge" }, level: undefined },
					failures: [],
				}),
		});
		return reply.promise;
	},
	resolveRoles: () => ({ kind: "resolved", purpose: "default", models: [] }),
	completeResolvedRoles: async () => ({ kind: "no-model" }),
}));

mock.module("../extensions/_shared/agent-definition.ts", () => ({
	declaresFlag: () => declaration.promise,
}));

const { default: taskCompletionJudge } = await import("../extensions/task-completion-judge/index.ts");

const DEADLINE_MS = 25_000;

type Outcome = { block?: boolean; reason?: string } | undefined;
type ToolCallHandler = (event: { toolName: string; toolCallId: string; input: unknown }, ctx: ExtensionContext) => Promise<Outcome>;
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

function setup() {
	let toolCall: ToolCallHandler | undefined;
	const logs: Log[] = [];
	const record = (message: string, fields: Record<string, unknown> = {}) => logs.push({ message, fields });
	const pi = {
		on: (event: string, handler: ToolCallHandler) => {
			if (event === "tool_call") toolCall = handler;
		},
		events: { emit: () => {} },
		logger: { info: record, warn: record },
	} as unknown as ExtensionAPI;
	taskCompletionJudge(pi);
	if (!toolCall) throw new Error("task-completion-judge did not register a tool_call handler");

	const sessionFile = `/tmp/completion-judge-deadline-${crypto.randomUUID()}.jsonl`;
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
				{
					type: "message",
					message: { role: "assistant", content: [{ type: "toolCall", id: "tc-1", name: "bash", arguments: { command: "bun test" } }] },
				},
				{
					type: "message",
					message: { role: "toolResult", toolCallId: "tc-1", isError: false, content: [{ type: "text", text: "12 pass" }] },
				},
			],
		},
	} as unknown as ExtensionContext;
	const handler = toolCall;
	const yieldCall = (id: string) => track(handler({ toolName: "yield", toolCallId: id, input: { data: { report: `done ${id}` } } }, ctx));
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
		const { yieldCall, verdicts } = setup();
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
		const { yieldCall, verdicts } = setup();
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
		const { yieldCall, verdicts } = setup();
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
