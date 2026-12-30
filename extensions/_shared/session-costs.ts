import { getSupportedEfforts, THINKING_EFFORTS } from "@oh-my-pi/pi-catalog";
import type { AgentDefinition, AgentSession, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { resolveConfiguredModelPatterns, resolveModelOverride } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { getPluginSettings } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/loader";
import { cfgTaskEnableEffort } from "@oh-my-pi/pi-coding-agent/task/settings";
import manifest from "../../package.json";
import { availableAgents, bindAgent } from "./agent-bindings.ts";
import { BUDGET_SETTING, type CostedCall, type CostLimit, CostMeter, type CostScope, type Effort, type Grader } from "./call-cost.ts";
import { toolSessionOf } from "./caller-session.ts";

const PLUGIN = "omp-subagent-ng";

export type TaskEffort = "lo" | "med" | "hi";

export type EffortSource = Pick<AgentSession, "model" | "thinkingLevel">;

export type SubagentTarget = {
	readonly agent: string | undefined;
	readonly model: string | string[] | undefined;
	readonly effort: TaskEffort | undefined;
	readonly inherits: EffortSource;
};

export type SessionCosts = {
	readonly session: AgentSession;
	readonly agents: () => Promise<ReadonlyMap<string, AgentDefinition>>;
	readonly subagentEffort: (target: SubagentTarget) => Promise<Effort>;
	readonly completionEffort: (model: string | undefined) => Effort;
	readonly admit: (calls: readonly CostedCall[]) => Promise<string | undefined>;
};

const effortNamed = (level: string | undefined): Effort | undefined => {
	const name = level === "off" ? "minimal" : level;
	return THINKING_EFFORTS.find((effort) => effort === name);
};

function knownEffort(level: string): Effort {
	const effort = effortNamed(level);
	if (effort === undefined) throw new Error(`${PLUGIN}: the host has no ${level} reasoning effort`);
	return effort;
}

const MEDIUM = knownEffort("medium");
const HIGH = knownEffort("high");

async function readBudget(cwd: string): Promise<number> {
	const raw: unknown = (await getPluginSettings(PLUGIN, cwd))[BUDGET_SETTING];
	if (raw === undefined) return manifest.omp.settings[BUDGET_SETTING].default;
	if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) return raw;
	throw new Error(`${PLUGIN} setting \`${BUDGET_SETTING}\` must be a positive number, not ${JSON.stringify(raw)}`);
}

function hostBudgetLeft(session: AgentSession): CostLimit | undefined {
	const tools = toolSessionOf(session, "eval");
	const turn = tools?.getTurnBudget?.();
	if (turn !== undefined && turn.total !== null) {
		return turn.hard ? { tokens: Math.max(0, turn.total - turn.spent), source: "turn" } : undefined;
	}
	const mode = tools?.getGoalModeState?.();
	const total = mode?.enabled ? mode.goal?.tokenBudget : undefined;
	return total === undefined || total === null ? undefined : { tokens: Math.max(0, total - (mode?.goal?.tokensUsed ?? 0)), source: "goal" };
}

async function readLimit(session: AgentSession, cwd: string): Promise<CostLimit> {
	const tokens = await readBudget(cwd);
	const left = hostBudgetLeft(session);
	return left !== undefined && left.tokens < tokens ? left : { tokens, source: "setting" };
}

function requestedEffort(model: AgentSession["model"], effort: TaskEffort): Effort | undefined {
	const levels = (model === undefined ? THINKING_EFFORTS : getSupportedEfforts(model)).filter((level) => level !== "persistent");
	switch (effort) {
		case "lo":
			return levels[0];
		case "med":
			return levels[(levels.length - 1) >> 1];
		case "hi":
			return levels.at(-1);
		default: {
			const unreachable: never = effort;
			return unreachable;
		}
	}
}

const resolveSelector = (session: AgentSession, selector: string | string[]): ReturnType<typeof resolveModelOverride> =>
	resolveModelOverride(resolveConfiguredModelPatterns(selector, session.settings), session.modelRegistry, session.settings);

const selectorEffort = ({ explicitThinkingLevel, thinkingLevel }: ReturnType<typeof resolveModelOverride>): Effort | undefined =>
	explicitThinkingLevel ? effortNamed(thinkingLevel) : undefined;

function subagentEffort(session: AgentSession, agent: AgentDefinition | undefined, target: SubagentTarget): Effort {
	const bound = agent === undefined ? undefined : bindAgent(session, agent);
	const binding = bound?.kind === "resolved" ? bound : undefined;
	const chosen = target.model === undefined ? undefined : resolveSelector(session, target.model);
	const requested =
		target.effort !== undefined && cfgTaskEnableEffort.get(session.settings)
			? requestedEffort(chosen?.model ?? binding?.model ?? target.inherits.model, target.effort)
			: undefined;
	return (
		(chosen === undefined ? undefined : selectorEffort(chosen)) ??
		requested ??
		effortNamed(binding?.thinking ?? agent?.thinkingLevel) ??
		effortNamed(target.inherits.thinkingLevel) ??
		HIGH
	);
}

function completionEffort(session: AgentSession, model: string | undefined): Effort {
	const requested = model?.trim() || "default";
	switch (requested.replace(/^@/, "")) {
		case "default":
		case "smol":
			return MEDIUM;
		case "slow":
			return selectorEffort(resolveSelector(session, "@slow")) ?? HIGH;
		default: {
			const tagged = session.getSessionAgents().find((agent) => agent.name === requested);
			return selectorEffort(resolveSelector(session, tagged?.model ?? requested)) ?? effortNamed(tagged?.thinkingLevel) ?? MEDIUM;
		}
	}
}

export function sessionCosts(
	session: AgentSession,
	ctx: ExtensionContext,
	scope: CostScope,
	grader: (ctx: ExtensionContext) => Grader,
): SessionCosts {
	const cwd = session.sessionManager.getCwd();
	const meter = new CostMeter(
		scope,
		() => readLimit(session, cwd),
		(calls) => grader(ctx)(calls),
	);
	let found: Promise<ReadonlyMap<string, AgentDefinition>> | undefined;
	const agents = (): Promise<ReadonlyMap<string, AgentDefinition>> => {
		found ??= availableAgents(session, cwd).then((list) => new Map(list.map((agent) => [agent.name, agent])));
		return found;
	};
	return {
		session,
		agents,
		subagentEffort: async (target) =>
			subagentEffort(session, target.agent === undefined ? undefined : (await agents()).get(target.agent), target),
		completionEffort: (model) => completionEffort(session, model),
		admit: (calls) => meter.admit(calls),
	};
}
