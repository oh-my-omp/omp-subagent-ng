import * as os from "node:os";
import { type AgentDefinition, type AgentSession, type ExtensionAPI, type ExtensionContext, z } from "@oh-my-pi/pi-coding-agent";
import { discoverAgents, getAgent } from "@oh-my-pi/pi-coding-agent/task/discovery";
import { READ_ONLY_TOOL_NAMES } from "@oh-my-pi/pi-coding-agent/task/read-only-policy";
import { getRepoRoot } from "@oh-my-pi/pi-coding-agent/task/worktree";
import { frontmatterOf } from "./agent-definition.ts";
import { callerSession } from "./caller-session.ts";

const isolatedProperty = z.object({ properties: z.object({ isolated: z.object({}) }) });
const isolatedParameterShapes = [isolatedProperty, z.object({ properties: z.object({ tasks: z.object({ items: isolatedProperty }) }) })];

const taskOffersIsolation = (pi: Pick<ExtensionAPI, "getAllTools">): boolean =>
	pi.getAllTools().some(({ name, parameters }) => {
		if (name !== "task") return false;
		const schema = typeof parameters === "function" ? parameters.toJsonSchema() : parameters;
		return isolatedParameterShapes.some((shape) => shape.safeParse(schema).success);
	});

export async function isolationAvailable(pi: Pick<ExtensionAPI, "getAllTools">, cwd: string): Promise<boolean> {
	if (!taskOffersIsolation(pi)) return false;
	return getRepoRoot(cwd).then(
		() => true,
		() => false,
	);
}

export type IsolationCandidate = {
	readonly label: string;
	readonly agent: string | undefined;
	readonly isolated: boolean;
};

export type DispatchSurface = "task" | "fork_task";

const FIX: Readonly<Record<DispatchSurface, string>> = {
	task: "Re-dispatch them with `isolated: true`. For work that only reads, name a read-only agent such as `task:readonly`.",
	fork_task:
		'Re-dispatch them with `workspace: "isolated_from_caller"`. For work that only reads, use `task` with a read-only agent such as `task:readonly`.',
};

export async function isReadOnlyRole(definition: AgentDefinition | undefined): Promise<boolean> {
	if (definition === undefined) return false;
	const tools = definition.tools;
	if (tools?.every((tool) => READ_ONLY_TOOL_NAMES.has(tool)) === true) return true;
	const frontmatter = await frontmatterOf(definition);
	if (frontmatter?.readOnly === true) return true;
	return frontmatter?.strictTools === true && tools?.every((tool) => tool === "lsp" || READ_ONLY_TOOL_NAMES.has(tool)) === true;
}

async function sharedWriters(
	candidates: readonly IsolationCandidate[],
	cwd: string,
	session: AgentSession | undefined,
): Promise<readonly string[]> {
	const { agents } = await discoverAgents(cwd, os.homedir(), session?.effectiveExtensionRoots);
	const available = [...agents, ...(session?.getSessionAgents() ?? [])];
	const writers = await Promise.all(
		candidates.map(async ({ agent, label }): Promise<readonly string[]> => {
			const name = agent?.trim();
			return (await isReadOnlyRole(name ? getAgent(available, name) : undefined)) ? [] : [label];
		}),
	);
	return writers.flat();
}

export async function refuseSharedWriters(options: {
	readonly pi: ExtensionAPI;
	readonly ctx: ExtensionContext;
	readonly cwd: string;
	readonly surface: DispatchSurface;
	readonly candidates: readonly IsolationCandidate[];
}): Promise<string | null> {
	const { pi, ctx, cwd, surface } = options;
	const shared = options.candidates.filter((candidate) => !candidate.isolated);
	if (shared.length === 0 || !(await isolationAvailable(pi, cwd))) return null;
	const writers = await sharedWriters(shared, cwd, callerSession(ctx));
	if (writers.length === 0) return null;
	pi.logger.info("isolation-nudge refused writers sharing the checkout", { surface, writers });
	const named = writers.map((label) => `\`${label}\``).join(", ");
	return `Not dispatched: ${named} can write files and would share this checkout. An agent that can write runs in its own worktree; the same call is refused again.\n${FIX[surface]}`;
}
