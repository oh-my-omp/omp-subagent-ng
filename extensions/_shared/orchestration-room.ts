import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { cfgTaskMaxRecursionDepth } from "@oh-my-pi/pi-coding-agent/task/settings";
import { sessionSettings } from "./settings.ts";

export function orchestrationRoom(maxRecursionDepth: number, depth: number): boolean {
	return maxRecursionDepth < 0 || depth + 2 <= maxRecursionDepth;
}

export function depthProblem(ctx: Pick<ExtensionContext, "agent">): string | undefined {
	const settings = sessionSettings(ctx);
	if (settings === undefined) return undefined;
	const maxRecursionDepth = cfgTaskMaxRecursionDepth.get(settings);
	const { depth } = ctx.agent;
	return orchestrationRoom(maxRecursionDepth, depth)
		? undefined
		: `the orchestrator dispatches subagents of its own, so \`task.maxRecursionDepth\` must be ${depth + 2} or more, or -1 (unlimited); it is ${maxRecursionDepth}`;
}
