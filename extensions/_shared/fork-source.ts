import type { AgentSession } from "@oh-my-pi/pi-coding-agent";
import { type AgentRef, AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { ensurePersistedRoster } from "@oh-my-pi/pi-coding-agent/registry/persisted-agents";
import { readParkedLevel } from "./fork-replica.ts";

export function lookupAgentRef(requested: string): AgentRef | undefined {
	const registry = AgentRegistry.global();
	let ref = registry.get(requested);
	if (ref?.kind === "advisor") ref = undefined;
	if (ref) return ref;
	const lower = requested.toLowerCase();
	return registry.list().find((candidate) => candidate.kind !== "advisor" && candidate.id.toLowerCase() === lower);
}

export async function sourceEffort(from: string | undefined, parent: AgentSession): Promise<Pick<AgentSession, "model" | "thinkingLevel">> {
	const requested = from?.trim();
	if (!requested || requested.toLowerCase() === "self") return parent;
	const parentFile = parent.sessionManager.getSessionFile();
	if (parentFile) await ensurePersistedRoster(AgentRegistry.global(), parentFile);
	const ref = lookupAgentRef(requested);
	if (ref?.session) return ref.session;
	const kept = ref?.sessionFile ? await readParkedLevel(ref.sessionFile) : undefined;
	if (!kept) return parent;
	return { model: parent.modelRegistry.find(kept.provider, kept.id), thinkingLevel: kept.thinkingLevel };
}
