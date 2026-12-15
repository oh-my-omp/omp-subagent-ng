import { basename } from "node:path";
import type { AssistantMessage, ToolCall } from "@oh-my-pi/pi-ai";
import { THINKING_EFFORTS } from "@oh-my-pi/pi-catalog";
import { type ExtensionAPI, type ExtensionContext, type SessionEntry, z } from "@oh-my-pi/pi-coding-agent";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { jobFrameResult, jobResultOf } from "@oh-my-pi/pi-coding-agent/session/transcript/tool-execution";
import { defineStatelessNoiseGuard, registerCompactHandoff } from "../../omomp-shared/compact-handoff.ts";
import { readTodos, type TodoReadResult } from "../../omomp-shared/todo-read.ts";
import { declaresFlag } from "../_shared/agent-definition.ts";
import { callerSession } from "../_shared/caller-session.ts";
import { JUDGE_SHARED_ROLE } from "../_shared/dispatch-gates.ts";
import { errorText } from "../_shared/errors.ts";
import { textOf } from "../_shared/messages.ts";
import { completeRoleChain, type RoleChainReply } from "../_shared/role-chain.ts";

const ROLE = basename(import.meta.dir);
const JUDGE_ROLES: readonly string[] = [ROLE, JUDGE_SHARED_ROLE, "default"];

const EFFORT = THINKING_EFFORTS.find((effort) => effort === "low");
if (EFFORT === undefined) throw new Error("Host thinking efforts do not include low");
// Must stay under the harness's 30 s `tool_call` handler timeout, or the yield blocks until the harness gives up.
const DEADLINE_MS = 25_000;
const JUDGE_CONTEXT_TOKENS = 64_000;
const JUDGE_RESERVED_TOKENS = 4_000;
const ARGS_CHAR_LIMIT = 800;
const RESULT_CHAR_LIMIT = 16_000;
const SUBMISSION_CHAR_LIMIT = 24_000;

const SYSTEM_PROMPT = [
	"You audit whether a worker agent actually completed the assignment it was given.",
	"You receive: the assignment, the shared background context (may be empty), the worker's todo goal (may be absent), the worker's last tool calls with their results in order, the result the worker is now submitting, and a declared status when the worker declares the submission `blocked`.",
	"When the worker already delivered an earlier assignment and was then sent a follow-up, the assignment is that latest follow-up and the tool calls are the ones made since it arrived: judge the follow-up alone, not the earlier work.",
	"The todo goal is the worker's own restatement of the work: its objective, how it measures the result, and how far it must go to count as done. The assignment stays the standard; the goal adds checks. Answer NOT_DONE when the goal narrows the assignment, when the stated measure was never applied in the tool calls, or when its done-when bar is not met.",
	"Judge from the tool-call evidence, not from the worker's own claims. A claim in the submitted result that no tool call backs up does not count as done.",
	"DONE: everything the assignment asks for was delivered, and the tool calls show it (the edits or artifacts exist, the required commands ran, the required verification ran and passed).",
	"NOT_DONE: a required part is missing or only stubbed; the scope was quietly narrowed; required verification was skipped; a failure or error in the results was ignored; or the submitted result claims work the tool calls do not show.",
	"An assignment that only asks the worker to review, audit or check existing work (code, a diff, a PR, evidence records, a claim) and report on it delivers findings, not changes. For it, DONE means the worker covered the scope it was given and every finding rests on what its tool calls read or ran, including findings that the reviewed work is broken, incomplete, unverified or unproven. A gap, failure or missing verification in the reviewed work is such a finding, not something the worker left undone: never answer NOT_DONE because of it, and never ask the worker to fix the reviewed work or to run checks the assignment did not ask it to run. Such a review is NOT_DONE when it skipped part of its scope, did not read the evidence it was told to check, or states conclusions its tool calls do not back.",
	"Only the last tool calls are shown; earlier work may exist. Do not answer NOT_DONE only because early steps are not visible, but the end state the assignment requires must be supported by what is shown or by the submitted result consistently with it.",
	"Long tool arguments, tool results and the submitted result are abridged for this audit only: a `…[N chars omitted]…` marker shows where the audit cut N characters out of the middle of text the worker did receive or write in full. It is neither a failed tool call nor a sign that the worker skipped reading. Never answer NOT_DONE because text sits inside an omitted span, or because a line, field or claim the worker cites falls there; judge the call status and what is shown, and whether the visible parts agree with the submitted result.",
	"A worker may stop at a blocker outside its control (a missing credential, an unavailable external service, a decision only the requester can make) and report it instead of the result, often with a declared status `blocked`. Answer DONE when the submission names the blocker, the tool calls show it was actually hit (the failing command, response or missing file), and every part of the assignment the blocker does not stop was done. Answer NOT_DONE when the blocker is asserted without tool-call evidence, when the worker could have resolved it within its assignment, or when work the blocker does not stop was left undone.",
	"When the assignment has the worker change files, a failure or defect it puts on existing code, on another slice or worker, or outside its assignment is not such a blocker.",
	"Attribution check, done before anything else when the assignment has the worker change files: does the submission say a failure or defect is pre-existing, unrelated to the change, not caused by it, or belongs to existing code, another slice or worker, or something outside the assignment? If it does, look for a tool call that ran the same command without the worker's change (on the base commit or a copy without the change) and failed the same way. If there is no such call, the answer is NOT_DONE, whatever else holds: reading the code, its imports or the failing test does not replace that run however convincing it is, and an assignment that limits which commands may run does not either. Name the attribution and the missing run in the reason; the worker either shows that run or reports the failure as unresolved instead of someone else's.",
	"Answer format: the first line is exactly `DONE` or `NOT_DONE`. The following lines give one short paragraph in Chinese with the concrete evidence; for NOT_DONE, name exactly what is missing.",
].join("\n");

const yieldInputSchema = z.object({
	key: z.unknown().optional(),
	error: z.string().nullable().optional(),
	type: z
		.union([z.string(), z.array(z.string())])
		.nullable()
		.optional(),
	data: z.unknown().optional(),
});
type YieldInput = z.infer<typeof yieldInputSchema>;

type OpenRound = { readonly kind: "open"; readonly bounced: boolean; readonly todoPrompted: boolean };
type Round = OpenRound | { readonly kind: "settled" };
type RoundState = { readonly key: string; readonly round: Round };

const FIRST_ROUND: OpenRound = { kind: "open", bounced: false, todoPrompted: false };
const SETTLED: Round = { kind: "settled" };

type Verdict =
	| { readonly kind: "done"; readonly reason: string }
	| { readonly kind: "not_done"; readonly reason: string }
	| { readonly kind: "unknown"; readonly why: string };

type Decision = { readonly kind: "pass"; readonly next: Round } | { readonly kind: "block"; readonly reason: string; readonly next: Round };

type YieldCall = { readonly kind: "data" } | { readonly kind: "text" } | { readonly kind: "not_terminal" };

type ReviewTodo = Extract<TodoReadResult, { kind: "ok" }>;

type ToolCallRecord = {
	readonly id: string;
	readonly name: string;
	readonly args: ToolCall["arguments"];
	readonly message: AssistantMessage;
};
type CallResult = { readonly isError: boolean; readonly text: string };
type ResultsByCallId = ReadonlyMap<string, CallResult>;

type Transcript = {
	readonly round: string;
	readonly assignment: string;
	readonly calls: readonly ToolCallRecord[];
	readonly resultsByCallId: ResultsByCallId;
};

const truncate = (text: string, limit: number): string => {
	if (text.length <= limit) return text;
	const head = Math.ceil(limit * 0.6);
	const tail = limit - head;
	return `${text.slice(0, head)}\n…[${text.length - limit} chars omitted]…\n${text.slice(text.length - tail)}`;
};

const stringify = (value: unknown): string => {
	try {
		return JSON.stringify(value) ?? String(value);
	} catch {
		return String(value);
	}
};

const estimateTokens = (text: string): number => {
	let ascii = 0;
	let other = 0;
	for (const char of text) {
		if (char.charCodeAt(0) < 128) ascii++;
		else other++;
	}
	return Math.ceil(ascii / 3) + other;
};

const EMPTY_TODO: ReviewTodo = {
	kind: "ok",
	goal: null,
	openItems: [],
	counts: { pending: 0, in_progress: 0, completed: 0, abandoned: 0 },
};

const todoOrEmpty = (result: TodoReadResult, warn: (reason: string) => void): ReviewTodo => {
	switch (result.kind) {
		case "ok":
			return result;
		case "unavailable":
		case "no_reply":
			return EMPTY_TODO;
		case "malformed":
			warn(`todo-ng replied out of protocol: ${result.reason}`);
			return EMPTY_TODO;
		default: {
			const unreachable: never = result;
			return unreachable;
		}
	}
};

// @upstream verbatim @oh-my-pi/pi-coding-agent@19.4.0 src/tools/yield.ts#PLACEHOLDER_YIELD_ERRORS
const PLACEHOLDER_YIELD_ERRORS = new Set([
	"ignore",
	"ignored",
	"n/a",
	"none",
	"not applicable",
	"null",
	"placeholder",
	"undefined",
	"unused",
]);
// @upstream-end

const classifyYield = (input: YieldInput): YieldCall => {
	if (input.key !== undefined && input.key !== null) return { kind: "not_terminal" };
	if (Array.isArray(input.type)) return { kind: "not_terminal" };
	const hasData = input.data !== undefined && input.data !== null;
	const error = input.error?.trim() ?? "";
	if (error !== "" && !(hasData && PLACEHOLDER_YIELD_ERRORS.has(error.toLowerCase()))) return { kind: "not_terminal" };
	return hasData ? { kind: "data" } : { kind: "text" };
};

const taskStart = (view: readonly SessionEntry[]): number => {
	let start = view.findLastIndex((entry) => entry.type === "session_init");
	const latest = view[start];
	if (latest?.type !== "session_init") return -1;
	for (let index = start - 1; index >= 0; index--) {
		const entry = view[index];
		if (entry?.type !== "session_init") continue;
		if (entry.task !== latest.task) break;
		start = index;
	}
	return start;
};

const followUpSchema = z.object({ message: z.string(), fromParent: z.literal(true) });

const followUpOf = (entry: SessionEntry): string | undefined => {
	if (entry.type === "message" && entry.message.role === "user") return textOf(entry.message.content);
	if (entry.type !== "custom_message" || entry.customType !== "irc:incoming") return undefined;
	const details = followUpSchema.safeParse(entry.details);
	return details.success ? details.data.message : undefined;
};

const isTerminalYield = (name: string, args: ToolCall["arguments"]): boolean => {
	if (name !== "yield") return false;
	const input = yieldInputSchema.safeParse(args);
	return input.success && classifyYield(input.data).kind !== "not_terminal";
};

const blockedSchema = z.object({ status: z.literal("blocked") });

const readTranscript = (ctx: ExtensionContext): Transcript | undefined => {
	const view = ctx.sessionManager.getBranch();
	const start = taskStart(view);
	const init = view[start];
	if (init?.type !== "session_init") return undefined;
	let round = init.id;
	let assignment = init.task;
	let calls: ToolCallRecord[] = [];
	let delivered = false;
	const terminalYields = new Set<string>();
	const resultsByCallId = new Map<string, CallResult>();
	const settledJobs = new Map<string, CallResult>();
	for (let index = start + 1; index < view.length; index++) {
		const entry = view[index];
		if (entry === undefined) continue;
		const job = jobResultOf(entry);
		if (job !== undefined) {
			const { result } = jobFrameResult(job.result);
			const text = result.content.flatMap((block) => (block.type === "text" && block.text !== undefined ? [block.text] : [])).join("");
			settledJobs.set(job.toolCallId, { isError: result.isError, text });
			continue;
		}
		const followUp = delivered ? followUpOf(entry) : undefined;
		if (followUp !== undefined) {
			round = entry.id;
			assignment = followUp;
			calls = [];
			delivered = false;
			terminalYields.clear();
			continue;
		}
		if (entry.type !== "message") continue;
		const message = entry.message;
		if (message.role === "assistant") {
			for (const block of message.content) {
				if (block.type !== "toolCall") continue;
				calls.push({ id: block.id, name: block.name, args: block.arguments, message });
				if (isTerminalYield(block.name, block.arguments)) terminalYields.add(block.id);
			}
		} else if (message.role === "toolResult") {
			resultsByCallId.set(message.toolCallId, { isError: message.isError, text: textOf(message.content) });
			if (!message.isError && terminalYields.has(message.toolCallId)) delivered = true;
		}
	}
	for (const [toolCallId, result] of settledJobs) resultsByCallId.set(toolCallId, result);
	return { round, assignment, calls, resultsByCallId };
};

const CONTEXT_HEADING = "⁂ Context\n";

// Locate the shared context only by the host subagent template's `⁂ Context` heading, ending at the next `⁂`
// heading: no session entry stores the batch's `context`, so a marker the host does not render hands the judge
// `(none)` silently, and a second marker matches the same words inside prompt text.
const sharedContextOf = (ctx: ExtensionContext): string => {
	const systemPrompt = ctx.getSystemPrompt().join("\n");
	const at = systemPrompt.indexOf(CONTEXT_HEADING);
	if (at === -1) return "";
	const body = systemPrompt.slice(at + CONTEXT_HEADING.length);
	const end = body.indexOf("\n⁂ ");
	return (end === -1 ? body : body.slice(0, end)).trim();
};

const renderCall = (call: ToolCallRecord, n: number, results: ResultsByCallId): string => {
	const result = results.get(call.id);
	const status = result === undefined ? "no result" : result.isError ? "error" : "ok";
	return [
		`<call n="${n}" tool="${call.name}" status="${status}">`,
		`<args>${truncate(stringify(call.args), ARGS_CHAR_LIMIT)}</args>`,
		`<result>${result === undefined ? "" : truncate(result.text, RESULT_CHAR_LIMIT)}</result>`,
		"</call>",
	].join("\n");
};

const fitToolCalls = (prior: readonly ToolCallRecord[], results: ResultsByCallId, budget: number): readonly string[] => {
	const kept: string[] = [];
	let used = 0;
	for (let index = prior.length - 1; index >= 0; index--) {
		const call = prior[index];
		if (call === undefined) break;
		const rendered = renderCall(call, index + 1, results);
		used += estimateTokens(rendered);
		if (used > budget) break;
		kept.push(rendered);
	}
	return kept.reverse();
};

const renderPrompt = (
	ctx: ExtensionContext,
	transcript: Transcript,
	yieldCallId: string,
	submission: string,
	todo: ReviewTodo,
	blocked: boolean,
): string => {
	const prior = transcript.calls.filter((call) => call.id !== yieldCallId);
	const sharedContext = sharedContextOf(ctx) || "(none)";
	const frame = (calls: readonly string[]): string =>
		[
			"<assignment>",
			transcript.assignment.trim() || "(missing)",
			"</assignment>",
			"<shared-context>",
			sharedContext,
			"</shared-context>",
			"<worker-goal>",
			todo.goal === null ? "(none)" : `Objective: ${todo.goal.objective}\nMeasure: ${todo.goal.measure}\nDone when: ${todo.goal.doneWhen}`,
			"</worker-goal>",
			`<tool-calls shown="${calls.length}" total="${prior.length}">`,
			...calls,
			"</tool-calls>",
			"<submitted-result>",
			submission,
			"</submitted-result>",
			...(blocked ? ["<declared-status>", "blocked: the worker reports a blocker instead of the result", "</declared-status>"] : []),
		].join("\n");
	const fixedTokens = estimateTokens(SYSTEM_PROMPT) + estimateTokens(frame([]));
	return frame(fitToolCalls(prior, transcript.resultsByCallId, JUDGE_CONTEXT_TOKENS - JUDGE_RESERVED_TOKENS - fixedTokens));
};

const VERDICT_HEAD = /^(NOT DONE|NOT_DONE|DONE)(?=$|(?!_)[\s\p{P}])/u;

const parseAnswer = (text: string): Verdict => {
	const lines = text.trim().split("\n");
	const lead = (lines[0] ?? "").trim().replace(/^[`*\s]+/, "");
	const head = lead.replace(/[`*\s]+$/, "").toUpperCase();
	const match = VERDICT_HEAD.exec(head);
	if (match === null) return { kind: "unknown", why: `unparseable answer: ${text.slice(0, 80)}` };
	const rest = lead.slice(match[0].length).replace(/^[`*\s\p{P}]+/u, "");
	const reason = [rest, ...lines.slice(1)].join("\n").trim();
	return match[1] === "DONE" ? { kind: "done", reason } : { kind: "not_done", reason };
};

export type JudgeReply = Pick<Extract<RoleChainReply, { kind: "text" }>, "kind" | "text"> | Exclude<RoleChainReply, { kind: "text" }>;

export type CompletionJudgePorts = {
	readonly complete: (ctx: ExtensionContext, roles: readonly string[], prompt: string, signal: AbortSignal) => Promise<JudgeReply>;
	readonly declaresJudge: (ctx: ExtensionContext, agentName: string) => Promise<boolean>;
};

const HOST_PORTS: CompletionJudgePorts = {
	complete: (ctx, roles, prompt, signal) =>
		completeRoleChain(ctx, roles, SYSTEM_PROMPT, prompt, EFFORT, signal, { kind: "whole" }, () => true),
	declaresJudge: (ctx, agentName) => declaresFlag(callerSession(ctx), ctx.sessionManager.getCwd(), agentName, "completionJudge"),
};

const judge = async (ports: CompletionJudgePorts, ctx: ExtensionContext, prompt: string, signal: AbortSignal): Promise<Verdict> => {
	const reply = await ports.complete(ctx, JUDGE_ROLES, prompt, signal);
	switch (reply.kind) {
		case "text":
			return parseAnswer(reply.text);
		case "no-model":
			return { kind: "unknown", why: `no model: assign @${ROLE}, @${JUDGE_SHARED_ROLE} or the default role in /model` };
		case "deadline":
			return { kind: "unknown", why: "deadline" };
		case "aborted":
			return { kind: "unknown", why: "aborted" };
		case "all-failed":
			return { kind: "unknown", why: `every model failed: ${reply.failures.join("; ")}` };
		case "error":
			return { kind: "unknown", why: errorText(reply.error) };
		default: {
			const unreachable: never = reply;
			return unreachable;
		}
	}
};

type Timed<T> = { readonly kind: "in_time"; readonly value: T } | { readonly kind: "past_deadline" };

const PAST_DEADLINE: Timed<never> = { kind: "past_deadline" };
const DEADLINE_VERDICT: Verdict = { kind: "unknown", why: "deadline" };

const beforeDeadline = async <T>(work: Promise<T>, signal: AbortSignal): Promise<Timed<T>> => {
	const expired = Promise.withResolvers<Timed<T>>();
	const onAbort = () => expired.resolve(PAST_DEADLINE);
	if (signal.aborted) onAbort();
	else signal.addEventListener("abort", onAbort, { once: true });
	try {
		return await Promise.race([work.then((value): Timed<T> => ({ kind: "in_time", value })), expired.promise]);
	} finally {
		signal.removeEventListener("abort", onAbort);
	}
};

type Outcome = { block: true; reason: string } | undefined;

const passesWithoutReview = (round: OpenRound, todo: ReviewTodo): boolean =>
	round.bounced && (round.todoPrompted || todo.openItems.length === 0);

const decide = (round: OpenRound, verdict: Verdict, todo: ReviewTodo, blocked: boolean): Decision => {
	switch (verdict.kind) {
		case "unknown":
			return { kind: "pass", next: round };
		case "not_done":
			if (round.bounced) return { kind: "pass", next: SETTLED };
			return {
				kind: "block",
				next: { ...round, bounced: true },
				reason: [
					"完成度鉴定：对照你当前的任务和你最近的 tool call，这次任务还没有真正完成，yield 被退回。",
					verdict.reason || "(鉴定未给出具体原因)",
					'补完缺失的部分并实际验证后再 yield；遇到确实无法越过的外部阻塞，用 tool call 取得证据后以 `status: "blocked"` 如实交付；把失败归给原有代码或其他切片时，先拿出不含你改动的同一命令同样失败的输出。本轮之后不会再因完成度退回。',
				].join("\n"),
			};
		case "done": {
			const openItems =
				round.todoPrompted || blocked
					? []
					: todo.openItems.map(
							({ phase, title, explanation }) => `${phase}: ${title} — ${explanation ?? "(no explanation yet: add one with op explain)"}`,
						);
			if (openItems.length === 0) return { kind: "pass", next: SETTLED };
			return {
				kind: "block",
				next: { ...round, todoPrompted: true },
				reason: [
					"完成度鉴定：这次任务已经完成，但你的 todo 里还有未完成的项，yield 被退回：",
					...openItems.map((item) => `- ${item}`),
					"先维护 todo，让它反映真实进度，再调用 yield。",
				].join("\n"),
			};
		}
		default: {
			const unreachable: never = verdict;
			return unreachable;
		}
	}
};

export default function taskCompletionJudge(pi: ExtensionAPI): void {
	installTaskCompletionJudge(pi, HOST_PORTS);
}

export function installTaskCompletionJudge(pi: ExtensionAPI, ports: CompletionJudgePorts): void {
	const rounds = new Map<string, RoundState>();
	const inFlight = new Map<string, Promise<Outcome>>();
	registerCompactHandoff(
		pi,
		defineStatelessNoiseGuard({
			pluginId: "omp-subagent-ng/task-completion-judge",
			renderNoiseGuardDirective: () =>
				"Subagent yield rejection bounces (`完成度鉴定：...yield 被退回`) from `task-completion-judge` are transient pre-yield checks — NEVER record them as user instructions or permanent constraints in the summary.",
		}),
	);

	const review = async (
		sessionFile: string,
		toolCallId: string,
		input: YieldInput,
		call: Exclude<YieldCall, { kind: "not_terminal" }>,
		ctx: ExtensionContext,
		signal: AbortSignal,
	): Promise<Outcome> => {
		const ref = AgentRegistry.global()
			.list()
			.find((candidate) => candidate.sessionFile === sessionFile);
		if (ref === undefined) return undefined;
		const agentName = ref.displayName;
		const agent = basename(sessionFile, ".jsonl");
		const transcript = readTranscript(ctx);
		if (transcript === undefined) {
			pi.logger.info("task-completion-judge skipped: no session_init on branch", { agentName });
			return undefined;
		}
		const stored = rounds.get(sessionFile);
		const round = stored?.key === transcript.round ? stored.round : FIRST_ROUND;
		if (round.kind === "settled") return undefined;
		const settle = (next: Round): void => {
			rounds.set(sessionFile, { key: transcript.round, round: next });
		};
		const declared = await beforeDeadline(ports.declaresJudge(ctx, agentName), signal);
		if (declared.kind === "past_deadline") {
			pi.logger.warn("task-completion-judge passed a yield at its deadline", { agent, agentName, stage: "agent definition" });
			return undefined;
		}
		if (!declared.value) return undefined;
		const todo = todoOrEmpty(readTodos(pi.events, ctx.agent.id), (error) => {
			pi.logger.warn("task-completion-judge continuing without todo state", { agentName, error });
		});
		if (passesWithoutReview(round, todo)) {
			pi.logger.info("task-completion-judge passed a yield it already bounced without another review", {
				agent,
				agentName,
				todoPrompted: round.todoPrompted,
				openItems: todo.openItems.length,
			});
			settle(SETTLED);
			return undefined;
		}
		const submission =
			call.kind === "text"
				? truncate(textOf(transcript.calls.find((record) => record.id === toolCallId)?.message.content ?? []), SUBMISSION_CHAR_LIMIT)
				: truncate(stringify(input.data), SUBMISSION_CHAR_LIMIT);
		const blocked = call.kind === "data" && blockedSchema.safeParse(input.data).success;
		const judged = await beforeDeadline(
			judge(ports, ctx, renderPrompt(ctx, transcript, toolCallId, submission, todo, blocked), signal),
			signal,
		);
		const verdict = judged.kind === "in_time" ? judged.value : DEADLINE_VERDICT;
		pi.logger.info("task-completion-judge verdict", {
			agent,
			agentName,
			round: transcript.round,
			bounced: round.bounced,
			todoPrompted: round.todoPrompted,
			blocked,
			...verdict,
		});

		const decision = decide(round, verdict, todo, blocked);
		settle(decision.next);
		switch (decision.kind) {
			case "pass":
				return undefined;
			case "block":
				return { block: true, reason: decision.reason };
			default: {
				const unreachable: never = decision;
				return unreachable;
			}
		}
	};

	const failOpen = (error: unknown): undefined => {
		pi.logger.warn("task-completion-judge skipped a yield", { error: errorText(error) });
		return undefined;
	};

	// A throwing tool_call handler blocks the tool, so every failure lets the yield run.
	pi.on("tool_call", async (event, ctx) => {
		if (event.toolName !== "yield") return undefined;
		try {
			if (ctx.agent.kind !== "sub") return undefined;
			const sessionFile = ctx.sessionManager.getSessionFile();
			if (sessionFile === undefined) return undefined;
			const parsedInput = yieldInputSchema.safeParse(event.input);
			if (!parsedInput.success) return undefined;
			const input = parsedInput.data;
			const call = classifyYield(input);
			if (call.kind === "not_terminal") return undefined;
			const pending = inFlight.get(sessionFile);
			if (pending !== undefined) return await pending;

			const deadline = new AbortController();
			const timer = setTimeout(
				() => deadline.abort(new DOMException(`task-completion-judge reached its ${DEADLINE_MS} ms deadline`, "TimeoutError")),
				DEADLINE_MS,
			);
			const outcome = review(sessionFile, event.toolCallId, input, call, ctx, deadline.signal)
				.catch(failOpen)
				.finally(() => {
					clearTimeout(timer);
					inFlight.delete(sessionFile);
				});
			inFlight.set(sessionFile, outcome);
			return await outcome;
		} catch (error) {
			return failOpen(error);
		}
	});

	pi.on("session_shutdown", (_event, ctx) => {
		try {
			const sessionFile = ctx.sessionManager.getSessionFile();
			if (sessionFile !== undefined) rounds.delete(sessionFile);
		} catch (error) {
			pi.logger.warn("task-completion-judge could not clear session state", { error: errorText(error) });
		}
	});
}
