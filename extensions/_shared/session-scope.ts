import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { AgentRegistry, type AgentRegistryApi } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { isOrchestratorRef } from "./orchestrator.ts";

export type SessionScope = "main" | "swarm" | "outside";

export function sessionScope(ctx: Pick<ExtensionContext, "agent">, registry: AgentRegistryApi = AgentRegistry.global()): SessionScope {
	if (ctx.agent.kind === "main") return "main";
	const visited = new Set<string>();
	let id: string | undefined = ctx.agent.id;
	while (id !== undefined && !visited.has(id)) {
		visited.add(id);
		const ref = registry.get(id);
		if (ref === undefined) return "outside";
		if (isOrchestratorRef(ref)) return "swarm";
		id = ref.parentId;
	}
	return "outside";
}
