import { THINKING_EFFORTS } from "@oh-my-pi/pi-catalog";
import { type ExtensionAPI, type ExtensionContext, type TaskItem, type TaskParams, z, type zod } from "@oh-my-pi/pi-coding-agent";
import { declaresFlag } from "./agent-definition.ts";
import { callerSession } from "./caller-session.ts";
import { errorText } from "./errors.ts";
import { ORCHESTRATOR_AGENT } from "./orchestrator.ts";
import { type AttemptBudget, completeResolvedRoles, type ResolvedRoles, resolveRoles } from "./role-chain.ts";
import { modelLabel } from "./roles.ts";

export const JUDGE_SHARED_ROLE = "omp-subagent-ng";
export const SPLIT_CHECK_ROLE = "task-split-check";
export const DISPATCH_JUDGE_ROLES: readonly string[] = [SPLIT_CHECK_ROLE, JUDGE_SHARED_ROLE, "default"];
export const DEADLINE_MS = 25_000;
export const DEFAULT_MEMORY_LIMIT = 2_048;

const SPLIT_CHECK_KEY = "splitCheck";

export const MEDIUM_EFFORT: (typeof THINKING_EFFORTS)[number] =
	THINKING_EFFORTS.find((effort) => effort === "medium") ??
	(() => {
		throw new Error("omp-subagent-ng: host does not recognize medium reasoning effort");
	})();

export class BoundedSet {
	readonly #entries = new Set<string>();
	readonly #limit: number;

	constructor(limit = DEFAULT_MEMORY_LIMIT) {
		this.#limit = Math.max(1, limit);
	}

	has(value: string): boolean {
		return this.#entries.has(value);
	}

	add(value: string): void {
		if (this.#entries.has(value)) {
			this.#entries.delete(value);
			this.#entries.add(value);
			return;
		}
		if (this.#entries.size >= this.#limit) {
			const oldest = this.#entries.values().next();
			if (!oldest.done) this.#entries.delete(oldest.value);
		}
		this.#entries.add(value);
	}

	clear(): void {
		this.#entries.clear();
	}

	get size(): number {
		return this.#entries.size;
	}
}

export type DispatchItem = {
	readonly task?: string;
	readonly steps?: readonly string[];
	readonly name?: string;
	readonly agent?: string;
	readonly solutionSpace?: string;
};

export type DispatchCall = {
	readonly context: string | undefined;
	readonly items: readonly DispatchItem[];
};

const taskItemShape = {
	task: z
		.string()
		.refine((task) => task.trim() !== "")
		.optional(),
	steps: z
		.array(z.string())
		.min(1)
		.refine((steps) => steps.every((step) => step.trim() !== ""))
		.optional(),
	name: z.string().optional(),
	agent: z.string().optional(),
	solutionSpace: z.string().optional(),
} satisfies { [K in keyof TaskItem]?: zod.ZodLikeSchema<TaskItem[K]> };

const taskItemSchema: zod.ZodLikeSchema<TaskItem> = z
	.object(taskItemShape)
	.refine((item) => (item.task === undefined) !== (item.steps === undefined));

const batchShape = { context: z.string().optional(), tasks: z.array(taskItemSchema) } satisfies {
	[K in keyof TaskParams]?: zod.ZodLikeSchema<TaskParams[K]>;
};

const batchSchema: zod.ZodLikeSchema<Pick<TaskParams, "context"> & Required<Pick<TaskParams, "tasks">>> = z.object(batchShape);

export const parseTaskCall = (input: unknown): DispatchCall | null => {
	const batch = batchSchema.safeParse(input);
	if (batch.success) return { context: batch.data.context, items: batch.data.tasks };
	const flat = taskItemSchema.safeParse(input);
	return flat.success ? { context: undefined, items: [flat.data] } : null;
};

export type Verdict =
	| { readonly kind: "flagged" }
	| { readonly kind: "clear" }
	| { readonly kind: "repeat" }
	| { readonly kind: "unknown"; readonly why: string };

type Memory = "pass-repeats" | "skip-clear";

export type DeclaresFlag = (ctx: ExtensionContext, agent: string, key: string) => Promise<boolean>;

type Check = {
	readonly id: string;
	readonly covers: (ctx: ExtensionContext, agent: string | undefined, declares: DeclaresFlag) => Promise<boolean>;
	readonly question: string;
	readonly memory: Memory;
	readonly reason: (labels: string) => string;
};

const cwdOf = (ctx: ExtensionContext): string => ctx.sessionManager?.getCwd?.() ?? callerSession(ctx)?.sessionManager.getCwd?.() ?? "";

const sessionIdOf = (ctx: ExtensionContext): string =>
	ctx.sessionManager?.getSessionId?.() ?? callerSession(ctx)?.sessionId ?? ctx.agent.id;

const hostDeclaresFlag: DeclaresFlag = (ctx, agent, key) => declaresFlag(callerSession(ctx), cwdOf(ctx), agent, key);

const CHECKS: readonly Check[] = [
	{
		id: "split",
		covers: (ctx, agent, declares) => {
			const trimmed = agent?.trim();
			return ctx.agent.name === ORCHESTRATOR_AGENT && trimmed !== undefined && trimmed !== ""
				? declares(ctx, trimmed, SPLIT_CHECK_KEY)
				: Promise.resolve(false);
		},
		question: [
			"Does this one assignment cover more than one topic, so that it should have been split into separate assignments for separate workers?",
			"A topic is one subject: one question to answer, one outcome to deliver, one area to investigate. The number of files, documents, steps, or edits does not matter: one change applied across many files, or several documents written about the same subject, is still one topic.",
			"It covers several topics when it asks one worker to handle distinct subjects that do not depend on each other, for example a broad investigation sweeping several separate areas or questions, or unrelated features, bugs, or commands put into one assignment.",
			"Not several topics: steps toward one outcome; one change together with a check scoped to that change; several questions about the same subject; one subject spread over many files.",
			"Several topics also when it pairs a code change with running the repository's whole build, lint or test suite: that verification is an assignment of its own, run once by one verifier, or with `sh` in a `flow`, after every worker finished.",
			"For this question the shared context is background only. Judge the assignment text.",
			"`true` if the assignment covers more than one topic, `false` otherwise.",
		].join("\n"),
		memory: "pass-repeats",
		reason: (labels) =>
			`你没有好好规划任务：${labels} 把多个主题塞给了一个 agent，按主题拆成多个 item 后重新派发；全仓构建、lint 或测试套件也算单独的主题，等所有 worker 结束后，由一个 verifier 或 flow 里的一条 sh 命令统一跑一次。确认是单一主题的项可以原样重新派发，第二次直接放行。`,
	},
	{
		id: "report-limit",
		covers: (_ctx, agent) => {
			const trimmed = agent?.trim();
			return Promise.resolve(trimmed === undefined || trimmed === "" || trimmed.startsWith("task:"));
		},
		question: [
			"Does the dispatch limit the length of the report the worker returns: a cap on words, characters, lines, tokens, sentences, bullets or paragraphs, or an instruction to keep the report or answer short, brief or within some size?",
			"For this question both the shared context and the assignment count: a length limit in either one applies to this worker.",
			"Not a report limit: size requirements on a deliverable the worker writes into the repository or a file (a 200-word README section, a function under 50 lines); instructions to write a long report to a file and return its path.",
			"`true` if the dispatch limits the report length, `false` otherwise.",
		].join("\n"),
		memory: "skip-clear",
		reason: (labels) =>
			`禁止限制 task 系列 subagent 的报告字数：${labels} 的共享 context 或 task 限制了报告长度。删掉字数/长度限制后重新派发；报告长时让 worker 写入文件（如 \`local://<name>.md\`）并在回复里给出路径，而不是直接汇报全文。`,
	},
];

const LOW_TIER = "task:low";

const PATH_LIKE = /`[^`]*`|\S*[/\\]\S*|\S+\.[A-Za-z][A-Za-z0-9]{0,5}\b/g;

const CLAUSE_BREAK = /[\n.;:!?,。；：！？，、]+/;

const NEGATION = /\b(?:not|never|don't|do\s+not|without|skip|no)\b|不要|不用|无需|不需要|不必|禁止|别|勿/i;

const EN_EXECUTION =
	/^(?:[-*•>\d.)\s]*)(?:(?:please|then|and|also|first|next|finally|now|you\s+(?:must|should|will|need\s+to)|must|should)\s+)*(?:run|execute|launch|start(?!\s+by\b)|drive|perform|conduct|spin\s+up|boot|exercise|reproduce|smoke[-\s]?test|e2e[-\s]?test)\b/i;

const EN_RUNTIME =
	/\b(?:e2e|end[-\s]to[-\s]end|pty|sandbox(?:ed)?|orbstack|browser|playwright|puppeteer|exec_command|tern|interactive\s+acceptance|acceptance\s+(?:run|session)|real\s+(?:session|omp|runtime))\b|\bomp\s+(?:-p|--model|--print)\b/i;

const ZH_EXECUTION = /运行|执行|跑|启动|进行|做|开展/;

const ZH_RUNTIME = /端到端|交互式?验收|沙箱|浏览器|真实会话|真实\s*omp|PTY|e2e/i;

const asksRuntimeE2e = (text: string): boolean =>
	text
		.replace(PATH_LIKE, " ")
		.split(CLAUSE_BREAK)
		.some(
			(clause) =>
				!NEGATION.test(clause) &&
				((EN_EXECUTION.test(clause.trim()) && EN_RUNTIME.test(clause)) || (ZH_EXECUTION.test(clause) && ZH_RUNTIME.test(clause))),
		);

export function lowTierRuntimeE2e(items: readonly DispatchItem[]): readonly string[] {
	return items.flatMap((item, index) => {
		if (item.agent?.trim() !== LOW_TIER) return [];
		const texts = [item.steps?.join("\n") ?? item.task ?? "", item.solutionSpace ?? ""];
		if (!texts.some(asksRuntimeE2e)) return [];
		const name = item.name?.trim();
		return [`\`${name ? name : `item ${index + 1}`}\``];
	});
}

export const lowTierE2eReason = (labels: readonly string[]): string =>
	`task:low 不承担真实运行时验收：${labels.join("、")} 要求在 PTY、沙箱、浏览器或真实 omp 会话里执行端到端验证。把这些 item 改派给 task:mid，或在 flow 里用 sh 运行验收命令；task:low 只做代码改动和只读分析，只在路径或背景里提到 e2e、PTY 的项不受影响。`;

export const renderSystemPrompt = (checks: readonly Pick<Check, "id" | "question">[]): string =>
	[
		"You check one dispatch that an orchestrating agent is about to send to a single worker agent: a shared context describing the whole batch, plus one assignment for this worker.",
		"Answer each question below independently.",
		...checks.map((check) => `## Question \`${check.id}\`\n${check.question}`),
		`Answer with exactly one line per question, in the form \`<question id>: true\` or \`<question id>: false\`, and nothing else. Question ids: ${checks.map((check) => check.id).join(", ")}.`,
	].join("\n\n");

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export const parseAnswer = (text: string, checkId: string): Verdict => {
	const line = new RegExp(`^[\\s\`*-]*${escapeRegExp(checkId)}[\`*]*\\s*:\\s*[\`*]*(true|false)\\b`, "im").exec(text);
	if (line === null) return { kind: "unknown", why: `unparseable answer: ${text.slice(0, 80)}` };
	return line[1]?.toLowerCase() === "true" ? { kind: "flagged" } : { kind: "clear" };
};

export const renderPrompt = (context: string | undefined, item: DispatchItem): string =>
	[
		"<shared-context>",
		context?.trim() || "(none)",
		"</shared-context>",
		"<assignment>",
		(item.steps?.join("\n") ?? item.task ?? "").trim(),
		"</assignment>",
	].join("\n");

const sharedMemory = new BoundedSet();

const recall = (memory: BoundedSet, check: Check, key: string): Verdict | null => {
	if (!memory.has(key)) return null;
	switch (check.memory) {
		case "pass-repeats":
			return { kind: "repeat" };
		case "skip-clear":
			return { kind: "clear" };
		default: {
			const unreachable: never = check.memory;
			throw new Error(`unknown memory: ${String(unreachable)}`);
		}
	}
};

const memorize = (memory: BoundedSet, check: Check, key: string, verdict: Verdict): void => {
	switch (check.memory) {
		case "pass-repeats":
			if (verdict.kind !== "unknown") memory.add(key);
			return;
		case "skip-clear":
			if (verdict.kind === "clear") memory.add(key);
			return;
		default: {
			const unreachable: never = check.memory;
			throw new Error(`unknown memory: ${String(unreachable)}`);
		}
	}
};

export type AskReply = { readonly kind: "text"; readonly text: string } | Extract<Verdict, { kind: "unknown" }>;

export type DispatchItemAsk = (systemPrompt: string, prompt: string, signal: AbortSignal, budget: AttemptBudget) => Promise<AskReply>;

export type DispatchAsk = (ctx: ExtensionContext) => DispatchItemAsk;

export type DispatchLogger = {
	readonly info: (message: string, data?: Record<string, unknown>) => void;
	readonly warn: (message: string, data?: Record<string, unknown>) => void;
};

type ItemVerdicts = { readonly label: string; readonly verdicts: ReadonlyMap<Check, Verdict> };

export type DispatchJudgeOptions = {
	readonly log: DispatchLogger;
	readonly logPrefix: string;
	readonly roles?: readonly string[];
	readonly memory?: BoundedSet;
	readonly ask?: DispatchAsk;
	readonly declares?: DeclaresFlag;
};

export function createRoleAsk(log: DispatchLogger, logPrefix: string, roles: readonly string[] = DISPATCH_JUDGE_ROLES): DispatchAsk {
	return (ctx) => {
		let resolved: ResolvedRoles | undefined;
		return async (systemPrompt, prompt, signal, budget) => {
			resolved ??= resolveRoles(ctx, roles, MEDIUM_EFFORT);
			const reply = await completeResolvedRoles(
				ctx,
				resolved,
				systemPrompt,
				prompt,
				MEDIUM_EFFORT,
				signal,
				budget,
				(stopReason) => stopReason === "stop",
			);
			switch (reply.kind) {
				case "text":
					log.info(`${logPrefix} answered`, { model: modelLabel(reply.model.model), failures: reply.failures });
					return { kind: "text", text: reply.text };
				case "no-model":
					return {
						kind: "unknown",
						why: `no model: assign @${roles[0] ?? JUDGE_SHARED_ROLE}, @${JUDGE_SHARED_ROLE} or the default role in /model`,
					};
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
	};
}

export type DispatchJudge = {
	readonly inspect: (call: DispatchCall, ctx: ExtensionContext) => Promise<string | null>;
};

export function createDispatchJudge(options: DispatchJudgeOptions): DispatchJudge {
	const memory = options.memory ?? sharedMemory;
	const ask = options.ask ?? createRoleAsk(options.log, options.logPrefix, options.roles);
	const declares = options.declares ?? hostDeclaresFlag;

	const judgeItem = async (
		ctx: ExtensionContext,
		askItem: DispatchItemAsk,
		checks: readonly Check[],
		context: string | undefined,
		item: DispatchItem,
		label: string,
		signal: AbortSignal,
		budget: AttemptBudget,
	): Promise<ReadonlyMap<Check, Verdict>> => {
		const prompt = renderPrompt(context, item);
		const scope = `${sessionIdOf(ctx)}:${new Bun.CryptoHasher("sha256").update(prompt).digest("hex")}`;
		const keyOf = (check: Check): string => `${check.id}:${scope}`;
		const verdicts = new Map<Check, Verdict>();
		const pending: Check[] = [];
		for (const check of checks) {
			const known = recall(memory, check, keyOf(check));
			if (known === null) pending.push(check);
			else verdicts.set(check, known);
		}
		if (pending.length === 0) return verdicts;

		const reply = await askItem(renderSystemPrompt(pending), prompt, signal, budget);
		for (const check of pending) {
			const verdict = reply.kind === "text" ? parseAnswer(reply.text, check.id) : reply;
			if (verdict.kind === "unknown") {
				options.log.warn(`${options.logPrefix} check failed`, { check: check.id, item: label, error: verdict.why });
			}
			memorize(memory, check, keyOf(check), verdict);
			verdicts.set(check, verdict);
		}
		return verdicts;
	};

	return {
		async inspect(call: DispatchCall, ctx: ExtensionContext): Promise<string | null> {
			const e2e = lowTierRuntimeE2e(call.items);
			if (e2e.length > 0) return lowTierE2eReason(e2e);
			const deadline = AbortSignal.timeout(DEADLINE_MS);
			const budget: AttemptBudget = { kind: "split", deadlineAt: Date.now() + DEADLINE_MS };
			const askItem = ask(ctx);
			const judged: ItemVerdicts[] = (
				await Promise.all(
					call.items.map(async (item, index): Promise<ItemVerdicts | undefined> => {
						const covered = (
							await Promise.all(CHECKS.map(async (check) => ((await check.covers(ctx, item.agent, declares)) ? [check] : [])))
						).flat();
						if (covered.length === 0) return undefined;
						const trimmedName = item.name?.trim();
						const label = `\`${trimmedName ? trimmedName : `item ${index + 1}`}\``;
						return {
							label,
							verdicts: await judgeItem(ctx, askItem, covered, call.context, item, label, deadline, budget),
						};
					}),
				)
			).filter((entry): entry is ItemVerdicts => entry !== undefined);
			if (judged.length === 0) return null;
			options.log.info(`${options.logPrefix} verdicts`, {
				verdicts: judged.map(({ label, verdicts }) => ({
					label,
					...Object.fromEntries([...verdicts].map(([check, verdict]) => [check.id, verdict])),
				})),
			});

			const reasons = CHECKS.flatMap((check) => {
				const flagged = judged.filter(({ verdicts }) => verdicts.get(check)?.kind === "flagged").map(({ label }) => label);
				return flagged.length === 0 ? [] : [check.reason(flagged.join("、"))];
			});
			return reasons.length === 0 ? null : reasons.join("\n");
		},
	};
}

export function extensionLogger(pi: ExtensionAPI): DispatchLogger {
	return {
		info: (message, data) => pi.logger.info(message, data),
		warn: (message, data) => pi.logger.warn(message, data),
	};
}
