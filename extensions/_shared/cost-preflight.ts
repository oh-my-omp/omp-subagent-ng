import { z } from "@oh-my-pi/omptype/zod";
import type { Api, Model } from "@oh-my-pi/pi-ai";
import { getSupportedEfforts, THINKING_EFFORTS } from "@oh-my-pi/pi-catalog";
import type { AgentDefinition, AgentSession } from "@oh-my-pi/pi-coding-agent";
import { resolveConfiguredModelPatterns, resolveModelOverride } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { getPluginSettings } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/loader";
import { cfgTaskEnableEffort } from "@oh-my-pi/pi-coding-agent/task/settings";
import manifest from "../../package.json";
import { availableAgents, bindAgent } from "./agent-bindings.ts";

const PLUGIN = "omp-subagent-ng";
const BUDGET_SETTING = "preflight.budget";

export type PreflightJson = null | boolean | number | string | readonly PreflightJson[] | { readonly [key: string]: PreflightJson };

export const preflightJsonSchema = z.unknown().transform((value): PreflightJson => JSON.parse(JSON.stringify(value ?? null)));

export const recordedCallSchema = z.union([
	z.object({
		kind: z.literal("completion"),
		model: z.string().nullable(),
		inputChars: z.number(),
		sample: z.string(),
		site: z.string(),
	}),
	z.object({
		kind: z.literal("subagent"),
		via: z.enum(["flow_agent", "task", "fork_task", "subagent_swarm"]),
		agent: z.string(),
		model: z.string().nullable(),
		effort: z.enum(["lo", "med", "hi"]).nullable(),
		inputChars: z.number(),
		sample: z.string(),
		site: z.string(),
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

type Effort = (typeof THINKING_EFFORTS)[number];

const OUTPUT_UNIT: Readonly<Record<Effort, number>> = {
	minimal: 200,
	low: 300,
	medium: 400,
	high: 600,
	xhigh: 800,
	max: 1_000,
	persistent: 1_000,
};

export type Complexity = "A" | "B" | "C";

const COMPLEXITY_MULTIPLIER: Readonly<Record<Complexity, number>> = { A: 100, B: 50, C: 10 };

const CHEAPEST_CALL = COMPLEXITY_MULTIPLIER.C * Math.min(...Object.values(OUTPUT_UNIT));

export type PreflightLimit = {
	readonly tokens: number;
	readonly source: typeof BUDGET_SETTING | "turn_budget" | "goal_budget";
};

export async function readPreflightBudget(cwd: string): Promise<number> {
	const raw = (await getPluginSettings(PLUGIN, cwd))[BUDGET_SETTING];
	if (raw === undefined) return manifest.omp.settings[BUDGET_SETTING].default;
	if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) return raw;
	throw new Error(`${PLUGIN} setting \`${BUDGET_SETTING}\` must be a positive finite number, not ${JSON.stringify(raw)}`);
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

export function effectivePreflightLimit(budget: number, session: AgentSession | undefined): PreflightLimit {
	const configured: PreflightLimit = { tokens: budget, source: BUDGET_SETTING };
	const probe = session && readEvalToolSession(session);
	const turn = probe?.getTurnBudget?.();
	if (turn?.hard && turn.total !== null) {
		const remaining = Math.max(0, turn.total - turn.spent);
		return remaining < budget ? { tokens: remaining, source: "turn_budget" } : configured;
	}
	const goal = probe?.getGoalModeState?.();
	const total = goal?.enabled ? (goal.goal?.tokenBudget ?? null) : null;
	if (total === null) return configured;
	const remaining = Math.max(0, total - (goal?.goal?.tokensUsed ?? 0));
	return remaining < budget ? { tokens: remaining, source: "goal_budget" } : configured;
}

export const preflightCallCap = (limit: PreflightLimit): number => Math.floor(limit.tokens / CHEAPEST_CALL) + 1;

export type PreflightGroup = {
	readonly label: string;
	readonly effort: Effort;
	readonly sample: string;
	readonly count: number;
	readonly inputTokens: number;
};

const effortOf = (level: string | undefined): Effort | undefined =>
	level === "off" ? THINKING_EFFORTS[0] : THINKING_EFFORTS.find((effort) => effort === level);

const requireEffort = (level: string): Effort => {
	const effort = effortOf(level);
	if (effort === undefined) throw new Error(`${PLUGIN}: host does not recognize ${level} reasoning effort`);
	return effort;
};

type TaskEffort = NonNullable<Extract<BillableCall, { readonly kind: "subagent" }>["effort"]>;

function taskEffort(model: Model<Api> | undefined, requested: TaskEffort): Effort | undefined {
	const depths = (model === undefined ? THINKING_EFFORTS : getSupportedEfforts(model)).filter((effort) => effort !== "persistent");
	switch (requested) {
		case "lo":
			return depths[0];
		case "med":
			return depths[(depths.length - 1) >> 1];
		case "hi":
			return depths.at(-1);
		default: {
			const unreachable: never = requested;
			return unreachable;
		}
	}
}

function selected(session: AgentSession, selector: string): ReturnType<typeof resolveModelOverride> {
	return resolveModelOverride(resolveConfiguredModelPatterns(selector, session.settings), session.modelRegistry, session.settings);
}

function completionEffort(session: AgentSession | undefined, rawModel: string | null): Effort {
	const name = rawModel?.trim() ?? "";
	if (name === "slow" || name === "@slow") return requireEffort("high");
	const chosen = session && name !== "" ? selected(session, name) : undefined;
	return (chosen?.explicitThinkingLevel ? effortOf(chosen.thinkingLevel) : undefined) ?? requireEffort("medium");
}

function subagentEffort(
	session: AgentSession | undefined,
	agents: ReadonlyMap<string, AgentDefinition>,
	call: Extract<BillableCall, { readonly kind: "subagent" }>,
): Effort {
	if (session === undefined) return requireEffort("high");
	const agent = agents.get(call.agent);
	const bound = agent && bindAgent(session, agent);
	const chosen = call.model === null ? undefined : selected(session, call.model);
	const model = chosen?.model ?? (bound?.kind === "resolved" ? bound.model : session.model);
	const requested = call.effort !== null && cfgTaskEnableEffort.get(session.settings) ? taskEffort(model, call.effort) : undefined;
	return (
		requested ??
		(chosen?.explicitThinkingLevel ? effortOf(chosen.thinkingLevel) : undefined) ??
		(bound?.kind === "resolved" ? effortOf(bound.thinking) : undefined) ??
		effortOf(session.thinkingLevel) ??
		requireEffort("high")
	);
}

function labelOf(call: BillableCall): string {
	if (call.kind === "completion") return "completion()";
	switch (call.via) {
		case "flow_agent":
			return `agent("${call.agent}")`;
		case "subagent_swarm":
			return "tool.subagent_swarm()";
		case "task":
		case "fork_task":
			return `tool.${call.via}("${call.agent}")`;
		default: {
			const unreachable: never = call.via;
			return unreachable;
		}
	}
}

export async function groupCalls(
	calls: readonly BillableCall[],
	session: AgentSession | undefined,
	cwd: string,
): Promise<readonly PreflightGroup[]> {
	const agents = new Map<string, AgentDefinition>();
	if (session && calls.some((call) => call.kind === "subagent")) {
		for (const agent of await availableAgents(session, cwd)) agents.set(agent.name, agent);
	}
	const groups = new Map<string, { label: string; effort: Effort; sample: string; count: number; inputTokens: number }>();
	for (const call of calls) {
		const label = labelOf(call);
		const key = JSON.stringify([label, call.model, call.kind === "subagent" ? call.effort : null, call.site]);
		const inputTokens = Math.ceil(call.inputChars / 4);
		const group = groups.get(key);
		if (group === undefined) {
			const effort = call.kind === "completion" ? completionEffort(session, call.model) : subagentEffort(session, agents, call);
			groups.set(key, { label, effort, sample: call.sample, count: 1, inputTokens });
			continue;
		}
		group.count += 1;
		group.inputTokens += inputTokens;
		if (call.sample.length > group.sample.length) group.sample = call.sample;
	}
	return [...groups.values()];
}

const groupCost = (group: PreflightGroup, complexity: Complexity): number =>
	group.inputTokens + group.count * COMPLEXITY_MULTIPLIER[complexity] * OUTPUT_UNIT[group.effort];

const totalCost = (groups: readonly PreflightGroup[], complexityOf: (index: number) => Complexity): number =>
	groups.reduce((sum, group, index) => sum + groupCost(group, complexityOf(index)), 0);

export type ComplexityJudge = (groups: readonly PreflightGroup[]) => Promise<readonly Complexity[]>;

export type PreflightVerdict =
	| { readonly kind: "allow"; readonly unfinished: string | undefined }
	| { readonly kind: "block"; readonly reason: string };

const formatInt = (value: number): string => Math.round(value).toLocaleString("en-US");

function refusal(
	surface: PreflightSurface,
	groups: readonly PreflightGroup[],
	complexityOf: (index: number) => Complexity,
	limit: PreflightLimit,
	bound: "exact" | "lowest complexity" | "capped",
): PreflightVerdict {
	const total = totalCost(groups, complexityOf);
	const atLeast = bound === "exact" ? "" : "at least ";
	const subject = surface === "eval" ? "This eval cell was not run" : "This flow was not started";
	const score = (total / Math.max(1, limit.tokens)).toFixed(2);
	return {
		kind: "block",
		reason: [
			`${subject}: the dry-run cost preflight scored it ${atLeast}${score}, over the limit of 1 (${atLeast}${formatInt(total)} estimated tokens against ${formatInt(limit.tokens)} from \`${limit.source}\`).`,
			...groups.map((group, index) => {
				const complexity = complexityOf(index);
				return `- ${group.label} x ${bound === "capped" ? ">=" : ""}${formatInt(group.count)}, effort ${group.effort}, complexity ${complexity}: ~${formatInt(groupCost(group, complexity))} tokens`;
			}),
			`Model price is not part of the score. Make fewer calls at once: tighten the loop bounds, put several items into one call, or run a small batch and look at its results first. If the volume is intended, ask the user to raise \`${BUDGET_SETTING}\` in the ${PLUGIN} plugin settings.`,
		].join("\n"),
	};
}

export async function judgePreflight(
	surface: PreflightSurface,
	groups: readonly PreflightGroup[],
	run: { readonly capped: boolean; readonly unfinished: string | undefined },
	limit: PreflightLimit,
	judge: ComplexityJudge,
): Promise<PreflightVerdict> {
	const cheapest = (): Complexity => "C";
	if (run.capped) return refusal(surface, groups, cheapest, limit, "capped");
	if (totalCost(groups, cheapest) > limit.tokens) return refusal(surface, groups, cheapest, limit, "lowest complexity");
	const allow: PreflightVerdict = { kind: "allow", unfinished: run.unfinished };
	if (totalCost(groups, () => "A") <= limit.tokens) return allow;
	const complexities = await judge(groups);
	const complexityOf = (index: number): Complexity => complexities[index] ?? "A";
	return totalCost(groups, complexityOf) > limit.tokens ? refusal(surface, groups, complexityOf, limit, "exact") : allow;
}
