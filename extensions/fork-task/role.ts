import * as os from "node:os";
import type { Model } from "@oh-my-pi/pi-ai";
import type { AgentDefinition, AgentSession } from "@oh-my-pi/pi-coding-agent";
import {
	resolveAgentModelPatterns,
	resolveConfiguredModelPatterns,
	resolveModelOverride,
} from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { discoverAgents, getAgent } from "@oh-my-pi/pi-coding-agent/task/discovery";
import { cfgTaskAgentModelOverrides, cfgTaskDisabledAgents } from "@oh-my-pi/pi-coding-agent/task/settings";
import { FORK_AGENT } from "../_shared/orchestrator.ts";

const ANTIGRAVITY_AGENT = "agy";
export const ANTIGRAVITY_PROVIDER = "antigravity";

export type ModelKey = Pick<Model, "provider" | "id">;

type RoleResolution =
	| { readonly kind: "none" }
	| {
			readonly kind: "role";
			readonly block: string;
			readonly model: string | string[] | undefined;
			readonly resolved: ModelKey | undefined;
			readonly output: AgentDefinition["output"];
	  }
	| { readonly kind: "error"; readonly message: string };

export type RoleResolver = (agent: string | undefined) => Promise<RoleResolution>;

function resolvedModel(parent: AgentSession, model: string | string[] | undefined): ModelKey | undefined {
	const active = parent.model;
	const activeModelPattern = active && `${active.provider}/${active.id}`;
	const patterns = resolveAgentModelPatterns({
		agentModel: model,
		settings: parent.settings,
		activeModelPattern,
	});
	const resolved = resolveModelOverride(patterns, parent.modelRegistry, parent.settings).model;
	if (resolved !== undefined) return resolved;
	return activeModelPattern === undefined
		? undefined
		: resolveModelOverride([activeModelPattern], parent.modelRegistry, parent.settings).model;
}

function runsAntigravity(parent: AgentSession, model: string | string[] | undefined): boolean {
	const patterns = resolveConfiguredModelPatterns(model, parent.settings);
	return resolveModelOverride(patterns, parent.modelRegistry, parent.settings).model?.provider === ANTIGRAVITY_PROVIDER;
}

export function roleResolver(parent: AgentSession): RoleResolver {
	let definitions: Promise<AgentDefinition[]> | undefined;
	return async (agent) => {
		if (!agent) return { kind: "none" };
		if (agent === FORK_AGENT)
			return { kind: "error", message: `\`${FORK_AGENT}\` is internal; omit \`agent\` to keep the source's model.` };
		if (cfgTaskDisabledAgents.get(parent.settings).includes(agent)) {
			return { kind: "error", message: `agent \`${agent}\` is disabled by \`task.disabledAgents\`.` };
		}
		definitions ??= discoverAgents(parent.sessionManager.getCwd(), os.homedir(), parent.effectiveExtensionRoots).then(({ agents }) => [
			...agents,
			...parent.getSessionAgents(),
		]);
		const definition = getAgent(await definitions, agent);
		if (!definition) return { kind: "error", message: `no agent definition named \`${agent}\`.` };
		const model = cfgTaskAgentModelOverrides.get(parent.settings)[agent] ?? definition.model;
		if (agent === ANTIGRAVITY_AGENT && !runsAntigravity(parent, model)) {
			return {
				kind: "error",
				message:
					"agent `agy` has no Antigravity model configured; the user binds the `@omp-antigravity-bridge` role to an `antigravity/…` model in `/model` first.",
			};
		}
		return {
			kind: "role",
			block: `<role agent="${agent}">\n${definition.systemPrompt.trim()}\n</role>`,
			model,
			resolved: resolvedModel(parent, model),
			output: definition.output,
		};
	};
}
