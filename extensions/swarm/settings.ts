import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { getPluginSettings } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/loader";
import manifest from "../../package.json";
import type { Delegation } from "./tools.ts";

const PLUGIN = "omp-subagent-ng";

export async function readDelegation(ctx: Pick<ExtensionContext, "cwd">): Promise<Delegation> {
	const raw: unknown = (await getPluginSettings(PLUGIN, ctx.cwd)).delegation;
	const value = raw === undefined ? manifest.omp.settings.delegation.default : raw;
	if (value === "direct" || value === "swarm") return value;
	throw new Error(`omp-subagent-ng setting \`delegation\` must be "direct" or "swarm", not ${JSON.stringify(value)}`);
}
