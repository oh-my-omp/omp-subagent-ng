export const SWARM_TOOL = "subagent_swarm";

export const DELEGATION_TOOLS = ["task", "fork_task", "flow"] as const;

export type Delegation = "direct" | "swarm";

export function mainToolSet(active: readonly string[], registered: ReadonlySet<string>, delegation: Delegation): string[] | undefined {
	const delegating = new Set<string>(DELEGATION_TOOLS);
	switch (delegation) {
		case "swarm":
			if (active.includes(SWARM_TOOL) && !active.some((name) => delegating.has(name))) return undefined;
			return [...active.filter((name) => !delegating.has(name) && name !== SWARM_TOOL), SWARM_TOOL];
		case "direct":
			if (!active.includes(SWARM_TOOL)) return undefined;
			return [
				...active.filter((name) => name !== SWARM_TOOL && !delegating.has(name)),
				...DELEGATION_TOOLS.filter((name) => registered.has(name)),
			];
		default: {
			const unreachable: never = delegation;
			return unreachable;
		}
	}
}

export function orchestrationRoom(maxRecursionDepth: number, depth: number): boolean {
	return maxRecursionDepth < 0 || depth + 2 <= maxRecursionDepth;
}
