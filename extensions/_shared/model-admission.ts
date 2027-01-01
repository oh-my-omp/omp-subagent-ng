import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { Api, Model } from "@oh-my-pi/pi-ai";
import { clampThinkingLevelForModel, getSupportedStandardEfforts, minimumSupportedEffort, THINKING_EFFORTS } from "@oh-my-pi/pi-catalog";
import type { AgentSession, BeforeSubagentSpawnEvent, BeforeSubagentSpawnEventResult } from "@oh-my-pi/pi-coding-agent";
import {
	formatModelStringWithRouting,
	resolveConfiguredModelPatterns,
	resolveModelOverride,
} from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import {
	findRetryFallbackCandidates,
	getRetryFallbackChains,
	type RetryFallbackResolutionContext,
	resolveRetryFallbackChainKey,
} from "@oh-my-pi/pi-coding-agent/session/retry-fallback-chains";
import { cfgRetry } from "@oh-my-pi/pi-coding-agent/session/settings";
import { cfgTaskPerCallModelAllow, perCallModelEnabled } from "@oh-my-pi/pi-coding-agent/task/settings";
import { processWeakMap } from "./process-state.ts";

export type AdmissionScope = Pick<AgentSession, "settings">;

export type EffortLimit = ThinkingLevel | "any";

export type CallEffort = ThinkingLevel | "undecided" | undefined;

const PLUGIN = "omp-subagent-ng";

const RULE = "`task.perCallModelAllow`, the only models omp-subagent-ng's subagents and model calls may use";

const labelOf = (model: Model<Api>): string => `${model.provider}/${model.id}`;

const LIMITS: readonly ThinkingLevel[] = [ThinkingLevel.Off, ...THINKING_EFFORTS];

export function entryLimit(entry: string, identity: string): EffortLimit | undefined {
	const text = entry.trim();
	if (text === identity) return "any";
	if (!text.startsWith(`${identity}:`)) return undefined;
	const suffix = text.slice(identity.length + 1);
	return LIMITS.find((level) => level === suffix);
}

function effortOn(model: Model<Api>, level: ThinkingLevel | undefined): ThinkingLevel | undefined {
	if (level === undefined || level === ThinkingLevel.Inherit) return undefined;
	if (level !== ThinkingLevel.Off) return clampThinkingLevelForModel(model, level);
	const { thinking } = model;
	return thinking?.requiresEffort && thinking.suppressWhenOff !== true ? (minimumSupportedEffort(model) ?? level) : level;
}

export function admitsModel({ settings }: AdmissionScope, model: Model<Api>, effort: CallEffort): boolean {
	const machine = cfgTaskPerCallModelAllow.get(settings.grantAuthority());
	if (!perCallModelEnabled(settings, "task") || machine.length === 0) return false;
	const live = cfgTaskPerCallModelAllow.get(settings);
	const identity = formatModelStringWithRouting(model);
	return [machine, live.length === 0 ? machine : live].every((list) =>
		list.some((entry) => {
			const limit = entryLimit(entry, identity);
			if (limit === undefined) return false;
			if (limit === "any" || effort === "undecided") return true;
			return effortOn(model, limit) === effortOn(model, effort);
		}),
	);
}

function describeCall({ settings }: AdmissionScope, model: Model<Api>, effort: CallEffort): string {
	const identity = formatModelStringWithRouting(model);
	const limits = cfgTaskPerCallModelAllow.get(settings.grantAuthority()).flatMap((entry) => entryLimit(entry, identity) ?? []);
	if (limits.length === 0 || limits.includes("any") || effort === "undecided") return labelOf(model);
	return `${labelOf(model)} at ${effort ?? "its default"} effort (listed only at ${limits.join(", ")})`;
}

export function sideTurnEffort({ model, thinkingLevel }: Pick<AgentSession, "model" | "thinkingLevel">): ThinkingLevel | undefined {
	const compat = model?.compat;
	if (model === undefined || compat === undefined) return thinkingLevel;
	const lowers =
		("supportsPerMessageEffort" in compat && compat.supportsPerMessageEffort === true) ||
		("supportsConfigurationUpdate" in compat && compat.supportsConfigurationUpdate === true && model.reasoningMode !== "pro");
	return lowers ? minimumSupportedEffort(model) : thinkingLevel;
}

export function requestRefusal(scope: AdmissionScope, model: Model<Api> | undefined, effort: CallEffort): string | undefined {
	return model === undefined || admitsModel(scope, model, effort)
		? undefined
		: `${PLUGIN}: this request was not sent: ${describeCall(scope, model, effort)} is not in ${RULE}. The user can add it to the list, or switch this agent to a listed model and effort.`;
}

type SpawnModels =
	| { readonly kind: "unchanged" }
	| { readonly kind: "narrowed"; readonly patterns: string[] }
	| { readonly kind: "refused"; readonly models: readonly string[] };

function admittedPatterns(session: AgentSession, patterns: readonly string[]): SpawnModels {
	const { settings, modelRegistry } = session;
	if (patterns.length === 0) {
		const inherited = session.model;
		return inherited === undefined || admitsModel(session, inherited, "undecided")
			? { kind: "unchanged" }
			: { kind: "refused", models: [labelOf(inherited)] };
	}
	const kept: string[] = [];
	const refused: string[] = [];
	for (const pattern of patterns) {
		const { model, explicitThinkingLevel, thinkingLevel } = resolveModelOverride([pattern], modelRegistry, settings);
		const effort =
			!explicitThinkingLevel || thinkingLevel === undefined || thinkingLevel === "auto" || thinkingLevel === ThinkingLevel.Inherit
				? "undecided"
				: thinkingLevel;
		if (model === undefined || admitsModel(session, model, effort)) kept.push(pattern);
		else refused.push(describeCall(session, model, effort));
	}
	if (refused.length === 0) return { kind: "unchanged" };
	return kept.length === 0 ? { kind: "refused", models: refused } : { kind: "narrowed", patterns: kept };
}

const routed = processWeakMap<true>("modelAdmission.routed");

export type SpawnModel = { readonly model: string | string[]; readonly note: string };

type SpawnModelSource = (event: BeforeSubagentSpawnEvent) => SpawnModel | undefined;

const sources = processWeakMap<SpawnModelSource>("modelAdmission.sources");

export function provideSpawnModel(session: AgentSession, source: SpawnModelSource): void {
	sources.set(session, source);
}

function admitted(
	session: AgentSession,
	agent: string,
	patterns: readonly string[],
	unchanged: BeforeSubagentSpawnEventResult | undefined,
): BeforeSubagentSpawnEventResult | undefined {
	const models = admittedPatterns(session, patterns);
	switch (models.kind) {
		case "unchanged":
			return unchanged;
		case "narrowed":
			return { ...unchanged, model: models.patterns };
		case "refused":
			return {
				block: true,
				reason: `\`${agent}\` was not started: it would run on ${models.models.join(", ")}, which is not in ${RULE}. The user can add it to the list, or set \`task.agentModelOverrides["${agent}"]\` or the agent's model role to a listed model.`,
			};
		default: {
			const unreachable: never = models;
			return unreachable;
		}
	}
}

export function admitSpawn(session: AgentSession, event: BeforeSubagentSpawnEvent): BeforeSubagentSpawnEventResult | undefined {
	if (routed.has(event)) return undefined;
	const provided = sources.get(session)?.(event);
	return provided === undefined
		? admitted(session, event.agent, event.patterns, undefined)
		: routeSpawn(session, event, provided.model, provided.note);
}

export function routeSpawn(
	session: AgentSession,
	event: BeforeSubagentSpawnEvent,
	model: string | string[],
	note?: string,
): BeforeSubagentSpawnEventResult | undefined {
	routed.set(event, true);
	const patterns = resolveConfiguredModelPatterns(model, session.settings);
	return admitted(session, event.agent, patterns, note === undefined ? { model } : { model, note });
}

const TIERS: ReadonlySet<string> = new Set(["smol", "default", "slow"]);

function completionSelector(session: AgentSession, requested: string): { readonly selector: string | string[]; readonly role?: string } {
	const role = requested.replace(/^@/, "");
	if (TIERS.has(role)) {
		return { selector: role === "default" && session.model !== undefined ? labelOf(session.model) : `@${role}`, role };
	}
	const tagged = session.getSessionAgents().find((agent) => agent.name === requested);
	return tagged?.model === undefined ? { selector: requested, role } : { selector: tagged.model };
}

type CompletionCall = { readonly model: Model<Api>; readonly effort: ThinkingLevel | undefined };

function completionEffort(
	role: string | undefined,
	model: Model<Api>,
	configured: ThinkingLevel | "auto" | undefined,
	inherited: ThinkingLevel | undefined,
): ThinkingLevel | undefined {
	if (configured !== undefined && configured !== "auto" && configured !== ThinkingLevel.Inherit) return configured;
	if (inherited !== undefined) return inherited;
	if (role !== "slow") return undefined;
	const efforts = getSupportedStandardEfforts(model);
	return efforts.find((effort) => effort === ThinkingLevel.High) ?? efforts.at(-1);
}

function completionCalls(session: AgentSession, requested: string): readonly CompletionCall[] {
	const { settings, modelRegistry } = session;
	const { selector, role } = completionSelector(session, requested);
	const patterns = resolveConfiguredModelPatterns(selector, settings);
	const tagged = session.getSessionAgents().find((agent) => agent.name === requested);
	const primary = patterns.flatMap((raw) => {
		const { model, thinkingLevel } = resolveModelOverride([raw], modelRegistry, settings);
		if (model === undefined) return [];
		const configured = role === "smol" || role === "default" ? undefined : (thinkingLevel ?? tagged?.thinkingLevel);
		return [{ raw, model, effort: completionEffort(role, model, configured, undefined), inherits: configured !== undefined }];
	})[0];
	if (primary === undefined) return [];
	const retry = cfgRetry.get(settings);
	if (!retry.enabled || !retry.modelFallback) return [primary];
	const context: RetryFallbackResolutionContext = {
		chains: getRetryFallbackChains(settings),
		getModelRole: (name) => settings.getModelRole(name),
		modelLookup: modelRegistry,
	};
	const calls: CompletionCall[] = [];
	const visited = new Set<string>();
	const pending: (CompletionCall & { readonly raw: string; readonly inherits: boolean; readonly chainRole?: string })[] = [
		role === undefined ? primary : { ...primary, chainRole: role },
	];
	for (let next = pending.shift(); next !== undefined; next = pending.shift()) {
		const visit = `${next.raw}|${next.effort ?? ""}`;
		if (visited.has(visit)) continue;
		visited.add(visit);
		calls.push(next);
		const chain = resolveRetryFallbackChainKey(context, next.raw, next.model, next.chainRole);
		if (chain === undefined) continue;
		const inherited = next.inherits ? next.effort : undefined;
		for (const { raw, thinkingLevel } of findRetryFallbackCandidates(context, chain, next.raw, next.model, { allowMissingPrimary: true })) {
			const { model } = resolveModelOverride([raw], modelRegistry, settings);
			if (model !== undefined)
				pending.push({ raw, model, effort: completionEffort(role, model, thinkingLevel, inherited), inherits: true });
		}
	}
	return calls;
}

export function completionRefusal(session: AgentSession, model: string | undefined): string | undefined {
	const requested = model?.trim() || "default";
	const refused = new Set(
		completionCalls(session, requested)
			.filter(({ model: candidate, effort }) => !admitsModel(session, candidate, effort))
			.map(({ model: candidate, effort }) => describeCall(session, candidate, effort)),
	);
	if (refused.size === 0) return undefined;
	return `This call was not run: completion() at \`${requested}\` may use ${[...refused].join(", ")}, which is not in ${RULE}. Use a model role whose model, effort and fallback chain are all listed.`;
}
