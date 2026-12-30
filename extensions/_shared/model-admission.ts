import type { Api, Model } from "@oh-my-pi/pi-ai";
import type { AgentSession, BeforeSubagentSpawnEvent, BeforeSubagentSpawnEventResult } from "@oh-my-pi/pi-coding-agent";
import { resolveConfiguredModelPatterns, resolveModelOverride } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import {
	findRetryFallbackCandidates,
	getRetryFallbackChains,
	type RetryFallbackResolutionContext,
	resolveRetryFallbackChainKey,
} from "@oh-my-pi/pi-coding-agent/session/retry-fallback-chains";
import { cfgRetry } from "@oh-my-pi/pi-coding-agent/session/settings";
import { assertPerCallModelApproved, PerCallModelError, parentModelGrantPattern } from "@oh-my-pi/pi-coding-agent/task/model-approval";
import { cfgTaskPerCallModelAllow, perCallModelEnabled } from "@oh-my-pi/pi-coding-agent/task/settings";
import { processWeakMap } from "./process-state.ts";

export type AdmissionScope = Pick<AgentSession, "settings" | "modelRegistry">;

const PLUGIN = "omp-subagent-ng";

const RULE = "`task.perCallModelAllow`, the only models omp-subagent-ng's subagents and model calls may use";

const labelOf = (model: Model<Api>): string => `${model.provider}/${model.id}`;

export function admitsModel({ settings, modelRegistry }: AdmissionScope, model: Model<Api>): boolean {
	if (!perCallModelEnabled(settings, "task") || cfgTaskPerCallModelAllow.get(settings.grantAuthority()).length === 0) return false;
	try {
		assertPerCallModelApproved(
			model,
			{ settings, agentName: PLUGIN, parentModelPattern: parentModelGrantPattern(model) },
			{ getAll: () => modelRegistry.getAll(), getAvailable: () => [model] },
		);
		return true;
	} catch (error) {
		if (error instanceof PerCallModelError) return false;
		throw error;
	}
}

export function requestRefusal(scope: AdmissionScope, model: Model<Api> | undefined): string | undefined {
	return model === undefined || admitsModel(scope, model)
		? undefined
		: `${PLUGIN}: this request was not sent: ${labelOf(model)} is not in ${RULE}. The user can add it to the list, or switch this agent to a listed model.`;
}

type SpawnModels =
	| { readonly kind: "unchanged" }
	| { readonly kind: "narrowed"; readonly patterns: string[] }
	| { readonly kind: "refused"; readonly models: readonly string[] };

function admittedPatterns(session: AgentSession, patterns: readonly string[]): SpawnModels {
	const { settings, modelRegistry } = session;
	if (patterns.length === 0) {
		const inherited = session.model;
		return inherited === undefined || admitsModel(session, inherited)
			? { kind: "unchanged" }
			: { kind: "refused", models: [labelOf(inherited)] };
	}
	const kept: string[] = [];
	const refused: string[] = [];
	for (const pattern of patterns) {
		const { model } = resolveModelOverride([pattern], modelRegistry, settings);
		if (model === undefined || admitsModel(session, model)) kept.push(pattern);
		else refused.push(labelOf(model));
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

function completionModels(session: AgentSession, requested: string): readonly Model<Api>[] {
	const { settings, modelRegistry } = session;
	const { selector, role } = completionSelector(session, requested);
	const patterns = resolveConfiguredModelPatterns(selector, settings);
	const primary = patterns.flatMap((raw) => {
		const { model } = resolveModelOverride([raw], modelRegistry, settings);
		return model === undefined ? [] : [{ raw, model }];
	})[0];
	if (primary === undefined) return [];
	const retry = cfgRetry.get(settings);
	if (!retry.enabled || !retry.modelFallback) return [primary.model];
	const context: RetryFallbackResolutionContext = {
		chains: getRetryFallbackChains(settings),
		getModelRole: (name) => settings.getModelRole(name),
		modelLookup: modelRegistry,
	};
	const models: Model<Api>[] = [];
	const visited = new Set<string>();
	const pending: { readonly raw: string; readonly model: Model<Api>; readonly role?: string }[] = [
		role === undefined ? primary : { ...primary, role },
	];
	for (let next = pending.shift(); next !== undefined; next = pending.shift()) {
		if (visited.has(next.raw)) continue;
		visited.add(next.raw);
		models.push(next.model);
		const chain = resolveRetryFallbackChainKey(context, next.raw, next.model, next.role);
		if (chain === undefined) continue;
		for (const { raw } of findRetryFallbackCandidates(context, chain, next.raw, next.model, { allowMissingPrimary: true })) {
			const { model } = resolveModelOverride([raw], modelRegistry, settings);
			if (model !== undefined) pending.push({ raw, model });
		}
	}
	return models;
}

export function completionRefusal(session: AgentSession, model: string | undefined): string | undefined {
	const requested = model?.trim() || "default";
	const refused = new Set(
		completionModels(session, requested)
			.filter((candidate) => !admitsModel(session, candidate))
			.map(labelOf),
	);
	if (refused.size === 0) return undefined;
	return `This call was not run: completion() at \`${requested}\` may use ${[...refused].join(", ")}, which is not in ${RULE}. Use a model role whose model and fallback chain are all listed.`;
}
