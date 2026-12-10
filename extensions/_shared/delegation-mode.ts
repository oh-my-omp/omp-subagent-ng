import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { getPluginSettings } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/loader";
import { cfgTaskMaxRecursionDepth } from "@oh-my-pi/pi-coding-agent/task/settings";
import manifest from "../../package.json";
import { callerSession } from "./caller-session.ts";

const PLUGIN = "omp-subagent-ng";

export type Delegation = "direct" | "swarm";

export function orchestrationRoom(maxRecursionDepth: number, depth: number): boolean {
	return maxRecursionDepth < 0 || depth + 2 <= maxRecursionDepth;
}

export async function readDelegation(ctx: Pick<ExtensionContext, "cwd">): Promise<Delegation> {
	const raw: unknown = (await getPluginSettings(PLUGIN, ctx.cwd)).delegation;
	const value = raw === undefined ? manifest.omp.settings.delegation.default : raw;
	if (value === "direct" || value === "swarm") return value;
	throw new Error(`omp-subagent-ng setting \`delegation\` must be "direct" or "swarm", not ${JSON.stringify(value)}`);
}

export const depthProblem = (maxRecursionDepth: number, depth: number): string =>
	`the orchestrator dispatches subagents of its own, so \`task.maxRecursionDepth\` must be ${depth + 2} or more, or -1 (unlimited); it is ${maxRecursionDepth}`;

export type MainMode = { readonly kind: "direct" } | { readonly kind: "swarm" } | { readonly kind: "no-room"; readonly problem: string };

export async function mainMode(ctx: ExtensionContext): Promise<MainMode | undefined> {
	if (ctx.agent.kind !== "main") return undefined;
	const session = callerSession(ctx);
	if (!session) return undefined;
	if ((await readDelegation(ctx)) === "direct") return { kind: "direct" };
	const maxRecursionDepth = cfgTaskMaxRecursionDepth.get(session.settings);
	if (orchestrationRoom(maxRecursionDepth, ctx.agent.depth)) return { kind: "swarm" };
	return { kind: "no-room", problem: depthProblem(maxRecursionDepth, ctx.agent.depth) };
}
