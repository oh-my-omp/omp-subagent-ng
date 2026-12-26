import * as os from "node:os";
import type { AgentDefinition, AgentSession } from "@oh-my-pi/pi-coding-agent";
import { resolveAgentModelPatterns, resolveModelOverride } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { discoverAgents, getAgent } from "@oh-my-pi/pi-coding-agent/task/discovery";
import { cfgTaskAgentModelOverrides, cfgTaskDisabledAgents } from "@oh-my-pi/pi-coding-agent/task/settings";
import { FORK_AGENT } from "../_shared/orchestrator.ts";

type RoleResolution =
	| { readonly kind: "none" }
	| {
			readonly kind: "role";
			readonly block: string;
			readonly model: string | string[] | undefined;
			readonly modelId: string | undefined;
			readonly output: AgentDefinition["output"];
	  }
	| { readonly kind: "error"; readonly message: string };

export type RoleResolver = (agent: string | undefined) => Promise<RoleResolution>;

function resolvedModelId(parent: AgentSession, model: string | string[] | undefined): string | undefined {
	const active = parent.model;
	const activeModelPattern = active && `${active.provider}/${active.id}`;
	const patterns = resolveAgentModelPatterns({
		agentModel: model,
		settings: parent.settings,
		activeModelPattern,
	});
	const resolved = resolveModelOverride(patterns, parent.modelRegistry, parent.settings).model?.id;
	if (resolved !== undefined) return resolved;
	return activeModelPattern === undefined
		? undefined
		: resolveModelOverride([activeModelPattern], parent.modelRegistry, parent.settings).model?.id;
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
		return {
			kind: "role",
			block: `<role agent="${agent}">\n${definition.systemPrompt.trim()}\n</role>`,
			model,
			modelId: resolvedModelId(parent, model),
			output: definition.output,
		};
	};
}
