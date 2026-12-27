import * as fs from "node:fs";
import * as path from "node:path";
import { z } from "@oh-my-pi/omptype/zod";
import type { Api, Model } from "@oh-my-pi/pi-ai";
import type { AgentDefinition, AgentSession } from "@oh-my-pi/pi-coding-agent";
import { resolveConfiguredModelPatterns, resolveModelOverride } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { getPluginSettings } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/loader";
import { cfgSessionMaxCost } from "@oh-my-pi/pi-coding-agent/session/settings";
import { getAgentDir } from "@oh-my-pi/pi-utils/dirs";
import manifest from "../../package.json";
import { availableAgents, bindAgent } from "./agent-bindings.ts";

const PLUGIN = "omp-subagent-ng";

export type PreflightJson = null | boolean | number | string | readonly PreflightJson[] | { readonly [key: string]: PreflightJson };

export const preflightJsonSchema = z.unknown().transform((value): PreflightJson => JSON.parse(JSON.stringify(value ?? null)));

export const recordedCallSchema = z.union([
	z.object({
		kind: z.literal("completion"),
		model: z.string().nullable(),
		promptChars: z.number(),
		systemChars: z.number(),
		structured: z.boolean(),
	}),
	z.object({
		kind: z.literal("judge"),
		items: z.number(),
		stateChars: z.number(),
		questionCount: z.number(),
	}),
	z.object({
		kind: z.literal("subagent"),
		via: z.enum(["flow_agent", "task", "fork_task", "subagent_swarm"]),
		agent: z.string(),
		model: z.string().nullable(),
		promptChars: z.number(),
	}),
	z.object({
		kind: z.literal("nested_flow"),
		op: z.enum(["start", "continue"]),
		path: z.string().nullable(),
		code: z.string().nullable(),
		goal: preflightJsonSchema,
	}),
]);

export type RecordedCall = z.infer<typeof recordedCallSchema>;
export type BillableCall = Exclude<RecordedCall, { readonly kind: "nested_flow" }>;

export type PreflightSurface = "eval" | "flow";

export type PreflightSettings = {
	readonly maxModelCalls: number;
	readonly maxSubagents: number;
	readonly maxTokens: number;
	readonly maxCostUsd: number;
};

export type EffectivePreflightLimits = PreflightSettings & {
	readonly tokenCapSource: "preflight.maxTokens" | "turn_budget" | "goal_budget";
	readonly costCapSource: "preflight.maxCostUsd" | "session.maxCost";
};

function readNumberSetting(
	rawSettings: Readonly<Record<string, unknown>>,
	key: "preflight.maxModelCalls" | "preflight.maxSubagents" | "preflight.maxTokens" | "preflight.maxCostUsd",
): number {
	const raw = rawSettings[key];
	const fallback = manifest.omp.settings[key].default;
	if (raw === undefined) return fallback;
	if (typeof raw === "number" && Number.isFinite(raw) && raw >= 0) return raw;
	throw new Error(`${PLUGIN} setting \`${key}\` must be a non-negative finite number, not ${JSON.stringify(raw)}`);
}

export async function readPreflightSettings(cwd: string): Promise<PreflightSettings> {
	const raw = await getPluginSettings(PLUGIN, cwd);
	return {
		maxModelCalls: readNumberSetting(raw, "preflight.maxModelCalls"),
		maxSubagents: readNumberSetting(raw, "preflight.maxSubagents"),
		maxTokens: readNumberSetting(raw, "preflight.maxTokens"),
		maxCostUsd: readNumberSetting(raw, "preflight.maxCostUsd"),
	};
}

type BudgetProbe = {
	readonly getTurnBudget?: () => { readonly total: number | null; readonly spent: number; readonly hard: boolean } | undefined;
	readonly getGoalModeState?: () =>
		| {
				readonly enabled: boolean;
				readonly goal?: { readonly tokenBudget?: number | null; readonly tokensUsed?: number } | null;
		  }
		| undefined;
};

function readEvalToolSession(session: AgentSession): BudgetProbe | undefined {
	const evalTool = session.getToolByName("eval");
	if (!evalTool || typeof evalTool !== "object" || !("session" in evalTool)) return undefined;
	const inner = evalTool.session;
	if (typeof inner !== "object" || inner === null) return undefined;
	return inner as BudgetProbe;
}

export function effectivePreflightLimits(base: PreflightSettings, session: AgentSession | undefined): EffectivePreflightLimits {
	let maxTokens = base.maxTokens;
	let tokenCapSource: EffectivePreflightLimits["tokenCapSource"] = "preflight.maxTokens";
	let maxCostUsd = base.maxCostUsd;
	let costCapSource: EffectivePreflightLimits["costCapSource"] = "preflight.maxCostUsd";

	if (session) {
		const sessionCap = cfgSessionMaxCost.get(session.settings);
		if (sessionCap !== undefined && Number.isFinite(sessionCap)) {
			const remainingUsd = Math.max(0, sessionCap - (session.costGate?.spent ?? 0));
			if (remainingUsd < maxCostUsd) {
				maxCostUsd = remainingUsd;
				costCapSource = "session.maxCost";
			}
		}

		const probe = readEvalToolSession(session);
		const turn = probe?.getTurnBudget?.();
		if (turn?.hard && turn.total !== null) {
			const remaining = Math.max(0, turn.total - turn.spent);
			if (remaining < maxTokens) {
				maxTokens = remaining;
				tokenCapSource = "turn_budget";
			}
		} else {
			const goal = probe?.getGoalModeState?.();
			const total = goal?.enabled ? (goal.goal?.tokenBudget ?? null) : null;
			if (total !== null) {
				const remaining = Math.max(0, total - (goal?.goal?.tokensUsed ?? 0));
				if (remaining < maxTokens) {
					maxTokens = remaining;
					tokenCapSource = "goal_budget";
				}
			}
		}
	}

	return {
		maxModelCalls: base.maxModelCalls,
		maxSubagents: base.maxSubagents,
		maxTokens,
		maxCostUsd,
		tokenCapSource,
		costCapSource,
	};
}

export function preflightHardCallCap(limits: Pick<PreflightSettings, "maxModelCalls" | "maxSubagents">): number {
	const scaled = Math.max(limits.maxModelCalls, limits.maxSubagents) * 8;
	return Math.min(5000, Math.max(256, scaled));
}

type Tier = "free" | "low" | "mid" | "high";

type Rate = {
	readonly label: string;
	readonly inputPerMillion: number;
	readonly outputPerMillion: number;
};

const FALLBACK_RATES: Readonly<Record<Tier, Omit<Rate, "label">>> = {
	free: { inputPerMillion: 0, outputPerMillion: 0 },
	low: { inputPerMillion: 0.8, outputPerMillion: 4.0 },
	mid: { inputPerMillion: 3.0, outputPerMillion: 15.0 },
	high: { inputPerMillion: 5.0, outputPerMillion: 25.0 },
};

const SUBAGENT_BASE_TOKENS: Readonly<Record<Tier, { readonly input: number; readonly output: number }>> = {
	free: { input: 12_000, output: 2_000 },
	low: { input: 24_000, output: 4_000 },
	mid: { input: 45_000, output: 8_000 },
	high: { input: 80_000, output: 16_000 },
};

function inferTier(hint: string): Tier {
	const lower = hint.toLowerCase();
	if (lower.includes("free")) return "free";
	if (
		lower.includes("smol") ||
		lower.includes("tiny") ||
		lower.includes("low") ||
		lower.includes("readonly") ||
		lower.includes("haiku") ||
		lower.includes("flash-lite")
	) {
		return "low";
	}
	if (
		lower.includes("high") ||
		lower.includes("slow") ||
		lower.includes("orchestrator") ||
		lower.includes("opus") ||
		lower === "default" ||
		lower === "@default"
	) {
		return "high";
	}
	return "mid";
}

function rateFromModel(model: Model<Api>): Rate {
	return {
		label: `${model.provider}/${model.id}`,
		inputPerMillion: model.cost.input,
		outputPerMillion: model.cost.output,
	};
}

const dispatchPriorsSchema = z.object({
	dispatch: z.object({
		byAgent: z.record(z.string(), z.object({ usd: z.number() })),
		byModel: z.record(z.string(), z.object({ usd: z.number() })),
	}),
});

async function readDispatchPriors(): Promise<
	{ byAgent: Readonly<Record<string, { usd: number }>>; byModel: Readonly<Record<string, { usd: number }>> } | undefined
> {
	try {
		const enabled = (await getPluginSettings(PLUGIN, "/"))["subagent-usage.enabled"];
		if (enabled !== true) return undefined;
		const raw = JSON.parse(fs.readFileSync(path.join(getAgentDir(), "subagent-usage", "calibration.json"), "utf8"));
		const parsed = dispatchPriorsSchema.safeParse(raw);
		return parsed.success ? parsed.data.dispatch : undefined;
	} catch {
		return undefined;
	}
}

function calibratedPriorUsd(
	priors: { byAgent: Readonly<Record<string, { usd: number }>>; byModel: Readonly<Record<string, { usd: number }>> } | undefined,
	agentName: string,
	modelLabel: string,
): number {
	if (!priors) return 0;
	let best = 0;
	const agentPrefix = `${agentName}|${modelLabel}|`;
	for (const [key, entry] of Object.entries(priors.byAgent)) {
		if (key.startsWith(agentPrefix) && entry.usd > best) best = entry.usd;
	}
	if (best > 0) return best;
	const modelPrefix = `${modelLabel}|`;
	for (const [key, entry] of Object.entries(priors.byModel)) {
		if (key.startsWith(modelPrefix) && entry.usd > best) best = entry.usd;
	}
	return best;
}

function fallbackRate(label: string, tier: Tier): Rate {
	const base = FALLBACK_RATES[tier];
	return { label, inputPerMillion: base.inputPerMillion, outputPerMillion: base.outputPerMillion };
}

function resolveSelectorModel(session: AgentSession, selector: string): Model<Api> | undefined {
	const patterns = resolveConfiguredModelPatterns(selector, session.settings);
	for (const candidate of patterns) {
		const resolved = resolveModelOverride([candidate], session.modelRegistry, session.settings);
		if (resolved.model) return resolved.model;
	}
	return resolveModelOverride([selector], session.modelRegistry, session.settings).model;
}

export type PricedBucket = {
	readonly key: string;
	readonly label: string;
	readonly modelLabel: string;
	readonly count: number;
	readonly tokens: number;
	readonly usd: number;
};

export type PreflightLedger = {
	readonly modelCalls: number;
	readonly subagentCalls: number;
	readonly estimatedTokens: number;
	readonly estimatedUsd: number;
	readonly capped: boolean;
	readonly buckets: readonly PricedBucket[];
};

export type PreflightVerdict =
	| { readonly kind: "allow"; readonly ledger: PreflightLedger }
	| { readonly kind: "block"; readonly reason: string; readonly ledger: PreflightLedger };

function charsToTokens(chars: number): number {
	return Math.ceil(Math.max(0, chars) / 4);
}

function usdForTokens(inputTokens: number, outputTokens: number, rate: Rate): number {
	return (inputTokens * rate.inputPerMillion + outputTokens * rate.outputPerMillion) / 1_000_000;
}

export type PreflightPricer = {
	readonly price: (calls: readonly BillableCall[], capped: boolean) => PreflightLedger;
};

export async function createPreflightPricer(session: AgentSession | undefined, cwd: string): Promise<PreflightPricer> {
	const agentsByName = new Map<string, AgentDefinition>();
	if (session) {
		const discovered = await availableAgents(session, cwd).catch(() => []);
		for (const def of discovered) agentsByName.set(def.name, def);
	}
	const priors = await readDispatchPriors();

	const resolveCompletionRate = (rawModel: string | null): Rate => {
		const trimmed = rawModel?.trim() ?? "";
		const selector =
			trimmed === "" || trimmed === "default" ? "@default" : trimmed === "smol" ? "@smol" : trimmed === "slow" ? "@slow" : trimmed;
		const tier = inferTier(trimmed === "" ? "default" : trimmed);
		if (session) {
			const matched = resolveSelectorModel(session, selector) ?? (selector === "@default" ? session.model : undefined);
			if (matched) return rateFromModel(matched);
		}
		return fallbackRate(trimmed === "" ? "default" : trimmed, tier);
	};

	const resolveJudgeRate = (): Rate => {
		if (session) {
			const matched = resolveSelectorModel(session, "@judge") ?? resolveSelectorModel(session, "@smol") ?? session.model;
			if (matched) return rateFromModel(matched);
		}
		return fallbackRate("@judge", "low");
	};

	const resolveSubagentRateAndTier = (agentName: string, rawModel: string | null): { readonly rate: Rate; readonly tier: Tier } => {
		const modelTrimmed = rawModel?.trim() ?? "";
		const tierHint = modelTrimmed !== "" ? `${agentName} ${modelTrimmed}` : agentName;
		const tier = inferTier(tierHint);
		if (session) {
			if (modelTrimmed !== "") {
				const bySelector = resolveSelectorModel(session, modelTrimmed);
				if (bySelector) return { rate: rateFromModel(bySelector), tier };
				const namedDef = agentsByName.get(modelTrimmed);
				if (namedDef) {
					const bound = bindAgent(session, namedDef);
					if (bound.kind === "resolved") return { rate: rateFromModel(bound.model), tier };
				}
			}
			const agentDef = agentsByName.get(agentName);
			if (agentDef) {
				const bound = bindAgent(session, agentDef);
				if (bound.kind === "resolved") return { rate: rateFromModel(bound.model), tier };
			}
			if (session.model) return { rate: rateFromModel(session.model), tier };
		}
		return { rate: fallbackRate(modelTrimmed !== "" ? modelTrimmed : agentName, tier), tier };
	};

	return {
		price(calls, capped) {
			let modelCalls = 0;
			let subagentCalls = 0;
			let estimatedTokens = 0;
			let estimatedUsd = 0;
			const bucketMap = new Map<string, { label: string; modelLabel: string; count: number; tokens: number; usd: number }>();

			const addBucket = (key: string, label: string, modelLabel: string, count: number, tokens: number, usd: number): void => {
				if (count <= 0) return;
				const existing = bucketMap.get(key);
				if (existing) {
					existing.count += count;
					existing.tokens += tokens;
					existing.usd += usd;
					return;
				}
				bucketMap.set(key, { label, modelLabel, count, tokens, usd });
			};

			for (const call of calls) {
				switch (call.kind) {
					case "completion": {
						const rate = resolveCompletionRate(call.model);
						const inputTokens = charsToTokens(call.promptChars + call.systemChars) + (call.structured ? 256 : 64);
						const outputTokens = 512;
						const tokens = inputTokens + outputTokens;
						const usd = usdForTokens(inputTokens, outputTokens, rate);
						modelCalls += 1;
						estimatedTokens += tokens;
						estimatedUsd += usd;
						addBucket(`completion|${rate.label}`, "completion()", rate.label, 1, tokens, usd);
						break;
					}
					case "judge": {
						if (call.items <= 0) break;
						const rate = resolveJudgeRate();
						const qCount = Math.max(1, call.questionCount);
						const perItemInput = charsToTokens(Math.ceil(call.stateChars / call.items)) + 128 + qCount * 32;
						const perItemOutput = qCount * 48;
						const inputTokens = perItemInput * call.items;
						const outputTokens = perItemOutput * call.items;
						const tokens = inputTokens + outputTokens;
						const usd = usdForTokens(inputTokens, outputTokens, rate);
						modelCalls += call.items;
						estimatedTokens += tokens;
						estimatedUsd += usd;
						addBucket(`judge|${rate.label}`, "judge/judge_batch()", rate.label, call.items, tokens, usd);
						break;
					}
					case "subagent": {
						const { rate, tier } = resolveSubagentRateAndTier(call.agent, call.model);
						const base = SUBAGENT_BASE_TOKENS[tier];
						const forkOverhead = call.via === "fork_task" ? 20_000 : 0;
						const inputTokens = base.input + forkOverhead + charsToTokens(call.promptChars);
						const outputTokens = base.output;
						const tokens = inputTokens + outputTokens;
						const usd = Math.max(usdForTokens(inputTokens, outputTokens, rate), calibratedPriorUsd(priors, call.agent, rate.label));
						const callLabel =
							call.via === "flow_agent"
								? `agent("${call.agent}")`
								: call.via === "subagent_swarm"
									? "tool.subagent_swarm()"
									: `tool.${call.via}("${call.agent}")`;
						subagentCalls += 1;
						estimatedTokens += tokens;
						estimatedUsd += usd;
						addBucket(`${call.via}|${call.agent}|${rate.label}`, callLabel, rate.label, 1, tokens, usd);
						break;
					}
					default: {
						const unreachable: never = call;
						return unreachable;
					}
				}
			}

			const buckets: PricedBucket[] = [...bucketMap.entries()].map(([key, value]) => ({ key, ...value }));
			return { modelCalls, subagentCalls, estimatedTokens, estimatedUsd, capped, buckets };
		},
	};
}

function formatUsd(amount: number): string {
	return `$${amount.toFixed(amount > 0 && amount < 0.01 ? 4 : 2)}`;
}

function formatInt(value: number): string {
	return Math.round(value).toLocaleString("en-US");
}

export function evaluatePreflightLedger(
	surface: PreflightSurface,
	ledger: PreflightLedger,
	limits: EffectivePreflightLimits,
): PreflightVerdict {
	const exceeded: string[] = [];
	const prefix = ledger.capped ? ">=" : "";

	if (ledger.capped && ledger.modelCalls <= limits.maxModelCalls && ledger.subagentCalls <= limits.maxSubagents) {
		exceeded.push(`dry-run hit the short-circuit call cap (${formatInt(ledger.modelCalls + ledger.subagentCalls)} calls)`);
	}
	if (ledger.modelCalls > limits.maxModelCalls) {
		exceeded.push(
			`model requests ${prefix}${formatInt(ledger.modelCalls)} > limit ${formatInt(limits.maxModelCalls)} (\`preflight.maxModelCalls\`)`,
		);
	}
	if (ledger.subagentCalls > limits.maxSubagents) {
		exceeded.push(
			`subagent dispatches ${prefix}${formatInt(ledger.subagentCalls)} > limit ${formatInt(limits.maxSubagents)} (\`preflight.maxSubagents\`)`,
		);
	}
	if (ledger.estimatedTokens > limits.maxTokens) {
		exceeded.push(
			`estimated tokens ${prefix}~${formatInt(ledger.estimatedTokens)} > limit ${formatInt(limits.maxTokens)} (\`${limits.tokenCapSource}\`)`,
		);
	}
	if (ledger.estimatedUsd > limits.maxCostUsd) {
		exceeded.push(
			`estimated cost ${prefix}~${formatUsd(ledger.estimatedUsd)} > limit ${formatUsd(limits.maxCostUsd)} (\`${limits.costCapSource}\`)`,
		);
	}

	if (exceeded.length === 0) return { kind: "allow", ledger };

	const lead =
		surface === "eval"
			? "This eval cell was blocked before execution by the dry-run cost preflight guard"
			: "flow cost preflight blocked execution before spawning subagents";
	const breakdown = ledger.buckets.map(
		(bucket) =>
			`- ${bucket.label} x ${prefix}${formatInt(bucket.count)} [${bucket.modelLabel}]: ~${formatInt(bucket.tokens)} tokens, ~${formatUsd(bucket.usd)}`,
	);
	const hint =
		surface === "eval"
			? "Reduce loop bounds, slice inputs into smaller batches, switch to cheaper model roles (`@task-low` / `smol`) or `judge_batch()`, or raise `omp-subagent-ng` `preflight.*` limits if intentional."
			: "Reduce loop/map fan-out, split the work across staged `continue` passes, switch leaf calls to `@task-low`, or raise `omp-subagent-ng` `preflight.*` limits if intentional.";

	return {
		kind: "block",
		ledger,
		reason: [`${lead}: ${exceeded.join("; ")}.`, ...breakdown, hint].join("\n"),
	};
}
