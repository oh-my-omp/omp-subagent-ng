import * as path from "node:path";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent";
import type { EffectiveExtensionRoots } from "@oh-my-pi/pi-coding-agent/capability/types";
import { loadSkillsFromDir } from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import { refreshAgentDiscovery } from "@oh-my-pi/pi-coding-agent/task/index";
import { toolSessionOf } from "./caller-session.ts";
import { processWeakMap } from "./process-state.ts";

export const INTERNAL_ROOT = path.resolve(import.meta.dir, "../../internal");

type Roots = () => EffectiveExtensionRoots;

const published = processWeakMap<string>("internalRoot.published");

const withInternal = (roots: EffectiveExtensionRoots): EffectiveExtensionRoots =>
	roots.explicit.includes(INTERNAL_ROOT) ? roots : { ...roots, explicit: [...roots.explicit, INTERNAL_ROOT] };

const extended =
	(given: Roots): Roots =>
	() =>
		withInternal(given());

const includesInternal = ({ explicit }: EffectiveExtensionRoots): boolean => explicit.includes(INTERNAL_ROOT);

export const reachesInternalRoot = (session: AgentSession): boolean => includesInternal(session.effectiveExtensionRoots);

export async function attachInternalRoot(session: AgentSession): Promise<void> {
	const tools = toolSessionOf(session, "task") ?? toolSessionOf(session, "eval");
	const toolRoots = tools?.effectiveExtensionRoots;
	if (tools !== undefined && toolRoots !== undefined && !includesInternal(toolRoots())) {
		tools.effectiveExtensionRoots = extended(toolRoots);
	}
	const sessionRoots = session.extensionRootsProvider;
	if (!includesInternal(sessionRoots())) {
		const roots = extended(sessionRoots);
		Object.defineProperties(session, {
			extensionRootsProvider: { configurable: true, get: () => roots },
			effectiveExtensionRoots: { configurable: true, get: () => roots() },
		});
	}
	await publishRoster(session);
}

export async function publishRoster(session: AgentSession): Promise<void> {
	const cwd = session.sessionManager.getCwd();
	const roots = session.effectiveExtensionRoots;
	const key = JSON.stringify([cwd, roots]);
	if (published.get(session) === key) return;
	await refreshAgentDiscovery(cwd, roots);
	published.set(session, key);
}

export async function offerInternalSkills(session: AgentSession): Promise<void> {
	if (session.skills.some((skill) => skill.filePath.startsWith(INTERNAL_ROOT))) return;
	const { skills } = await loadSkillsFromDir({ dir: path.join(INTERNAL_ROOT, "skills"), source: "omp-plugins:user" });
	const names = new Set(skills.map((skill) => skill.name));
	const kept = session.skills.filter((skill) => !names.has(skill.name));
	await session.skillRediscoveryHost().replaceSkills?.([...kept, ...skills]);
}
