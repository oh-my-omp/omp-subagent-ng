import { SWARM_TOOL } from "../_shared/orchestrator.ts";

export const SWARM_MESSAGE_TOOL = "swarm_message";

export const SWARM_TOOLS = [SWARM_TOOL, SWARM_MESSAGE_TOOL] as const;

export const DELEGATION_TOOLS = ["task", "fork_task", "flow"] as const;

export const ORCHESTRATOR_FORBIDDEN_TOOLS = ["wait", "edit", "ast_edit", "delete"] as const;

export type Delegation = "direct" | "swarm";

export function mainToolSet(active: readonly string[], registered: ReadonlySet<string>, delegation: Delegation): string[] | undefined {
	const delegating = new Set<string>(DELEGATION_TOOLS);
	const swarmSet = new Set<string>(SWARM_TOOLS);
	switch (delegation) {
		case "swarm": {
			const expectedSwarm = SWARM_TOOLS.filter((name) => registered.has(name));
			const hasAllSwarm = expectedSwarm.every((name) => active.includes(name));
			if (hasAllSwarm && !active.some((name) => delegating.has(name))) return undefined;
			return [...active.filter((name) => !delegating.has(name) && !swarmSet.has(name)), ...expectedSwarm];
		}
		case "direct":
			if (!active.some((name) => swarmSet.has(name))) return undefined;
			return [
				...active.filter((name) => !swarmSet.has(name) && !delegating.has(name)),
				...DELEGATION_TOOLS.filter((name) => registered.has(name)),
			];
		default: {
			const unreachable: never = delegation;
			return unreachable;
		}
	}
}

export function orchestratorToolSet(active: readonly string[]): string[] | undefined {
	const forbidden = new Set<string>(ORCHESTRATOR_FORBIDDEN_TOOLS);
	if (!active.some((name) => forbidden.has(name))) return undefined;
	return active.filter((name) => !forbidden.has(name));
}

export function orchestrationRoom(maxRecursionDepth: number, depth: number): boolean {
	return maxRecursionDepth < 0 || depth + 2 <= maxRecursionDepth;
}
