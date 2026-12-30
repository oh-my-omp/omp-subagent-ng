import { SWARM_MESSAGE_TOOL, SWARM_TOOL } from "../_shared/orchestrator.ts";

export const SWARM_TOOLS = [SWARM_TOOL, SWARM_MESSAGE_TOOL] as const;

export const ORCHESTRATOR_FORBIDDEN_TOOLS = ["wait"] as const;

export function mainToolSet(active: readonly string[], swarmOffered: boolean): string[] | undefined {
	const swarmTools = new Set<string>(SWARM_TOOLS);
	if (!swarmOffered) return active.some((name) => swarmTools.has(name)) ? active.filter((name) => !swarmTools.has(name)) : undefined;
	const missing = SWARM_TOOLS.filter((name) => !active.includes(name));
	return missing.length === 0 ? undefined : [...active, ...missing];
}

export function orchestratorToolSet(active: readonly string[]): string[] | undefined {
	const forbidden = new Set<string>(ORCHESTRATOR_FORBIDDEN_TOOLS);
	if (!active.some((name) => forbidden.has(name))) return undefined;
	return active.filter((name) => !forbidden.has(name));
}
