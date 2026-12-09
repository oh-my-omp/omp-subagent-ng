import type { AgentRef } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";

export const ORCHESTRATOR_AGENT = "swarm:orchestrator";

export const SWARM_TOOL = "subagent_swarm";

export function isOrchestratorRef(ref: AgentRef): boolean {
	return ref.kind === "sub" && (ref.displayName === ORCHESTRATOR_AGENT || ref.history?.agent === ORCHESTRATOR_AGENT);
}
