import * as os from "node:os";
import type { EffectiveExtensionRoots } from "@oh-my-pi/pi-coding-agent/capability/types";
import { discoverAgents } from "@oh-my-pi/pi-coding-agent/task/discovery";
import { getRepoRoot } from "@oh-my-pi/pi-coding-agent/task/worktree";
import { ORCHESTRATOR_AGENT } from "../_shared/orchestrator.ts";
import type { Brief } from "./brief.ts";

export type DiscoveredCustomAgent = {
	readonly name: string;
	readonly source: "project" | "user";
	readonly model?: string;
};

export type SwarmPreflight = {
	readonly cwd: string;
	readonly hasForkTask: boolean;
	readonly gitRoot: string | undefined;
	readonly customAgents: readonly DiscoveredCustomAgent[];
};

async function resolveGitRoot(cwd: string): Promise<string | undefined> {
	try {
		return await getRepoRoot(cwd);
	} catch {
		return undefined;
	}
}

export async function runSwarmPreflight(cwd: string, hasForkTask: boolean, roots?: EffectiveExtensionRoots): Promise<SwarmPreflight> {
	const [gitRoot, discovered] = await Promise.all([resolveGitRoot(cwd), discoverAgents(cwd, os.homedir(), roots)]);
	const customAgents: DiscoveredCustomAgent[] = discovered.agents
		.filter(
			(agent): agent is typeof agent & { source: "project" | "user" } =>
				(agent.source === "project" || agent.source === "user") && agent.name !== ORCHESTRATOR_AGENT,
		)
		.map((agent) => ({
			name: agent.name,
			source: agent.source,
			...(agent.model ? { model: Array.isArray(agent.model) ? agent.model.join(", ") : agent.model } : {}),
		}));
	return { cwd, hasForkTask, gitRoot, customAgents };
}

export function orchestratorContext(hasForkTask: boolean): string {
	return hasForkTask
		? "You are the orchestrator the main agent's `subagent_swarm` call started; the main agent is talking with the user. The assignment below is its brief to you. Dispatch the work with `task`, `fork_task` and `flow` yourself, check what comes back, and yield the deliverable."
		: "You are the orchestrator the main agent's `subagent_swarm` call started; the main agent is talking with the user. The assignment below is its brief to you. `fork_task` is not registered in this session, so dispatch the work with `task` and `flow` yourself, check what comes back, and yield the deliverable.";
}

export function runtimeEnvironmentLines(preflight: SwarmPreflight, changes: Brief["changes"]): readonly string[] {
	const lines: string[] = [
		preflight.hasForkTask
			? "Dispatch tools: `task`, `fork_task`, and `flow` are available."
			: "Dispatch tools: `task` and `flow` are available; `fork_task` is not registered in this session (do not call or require `fork_task`).",
	];
	if (preflight.gitRoot !== undefined) {
		lines.push(`Git isolation root: \`${preflight.gitRoot}\` (\`isolated: true\` worktrees branch from this repository).`);
	} else if (changes === "files") {
		lines.push(
			`Git isolation root: none — session cwd \`${preflight.cwd}\` is not inside a Git repository, so \`isolated: true\` will fail with "Git repository not found". Dispatch writers on disjoint paths with \`isolated: false\`, or report to Main that the session must be opened inside the target Git repository if worktree isolation is required.`,
		);
	} else {
		lines.push(
			`Git isolation root: none (session cwd \`${preflight.cwd}\` is not inside a Git repository; read-only tasks use \`isolated: false\`).`,
		);
	}
	if (preflight.customAgents.length > 0) {
		const listed = preflight.customAgents
			.map((agent) => `\`${agent.name}\` (${agent.source}${agent.model ? `, model: ${agent.model}` : ""})`)
			.join(", ");
		lines.push(`Discoverable custom agents in this cwd: ${listed}.`);
	}
	return lines;
}
