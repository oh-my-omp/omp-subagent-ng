import { getPluginSettings } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/loader";
import { PluginManager } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/manager";
import manifest from "../../package.json";

const PLUGIN = "omp-subagent-ng";
const KEY = "subagent-usage.enabled";
const MACHINE = "/";

export async function consented(): Promise<boolean> {
	const raw: unknown = (await getPluginSettings(PLUGIN, MACHINE))[KEY];
	const value = raw === undefined ? manifest.omp.settings[KEY].default : raw;
	if (typeof value === "boolean") return value;
	throw new Error(`${PLUGIN} setting \`${KEY}\` must be true or false, not ${JSON.stringify(value)}`);
}

export async function setConsent(enabled: boolean): Promise<void> {
	await new PluginManager(MACHINE).setPluginSetting(PLUGIN, KEY, enabled);
}
