import { createHash } from "node:crypto";
import * as os from "node:os";
import {
	type AgentDefinition,
	type AgentProgress,
	type AgentSession,
	type ExtensionAPI,
	type ExtensionContext,
	z,
	type zod,
} from "@oh-my-pi/pi-coding-agent";
import { discoverAgents, getAgent } from "@oh-my-pi/pi-coding-agent/task/discovery";
import { READ_ONLY_TOOL_NAMES } from "@oh-my-pi/pi-coding-agent/task/read-only-policy";
import { getRepoRoot } from "@oh-my-pi/pi-coding-agent/task/worktree";
import { frontmatterOf } from "./agent-definition.ts";
import { callerSession } from "./caller-session.ts";
import { BoundedSet } from "./dispatch-gates.ts";

export type SpawnRecord = Pick<AgentProgress, "index" | "id">;

const spawnShape = { index: z.number(), id: z.string() } satisfies { [K in keyof SpawnRecord]: zod.ZodLikeSchema<SpawnRecord[K]> };
const taskDetailsSchema: zod.ZodLikeSchema<{ readonly progress: readonly SpawnRecord[] }> = z.object({
	progress: z.array(z.object(spawnShape)),
});

export const spawnProgress = (details: unknown): readonly SpawnRecord[] => {
	const parsed = taskDetailsSchema.safeParse(details);
	return parsed.success ? parsed.data.progress : [];
};

const isolatedProperty = z.object({ properties: z.object({ isolated: z.object({}) }) });
const isolatedParameterShapes = [isolatedProperty, z.object({ properties: z.object({ tasks: z.object({ items: isolatedProperty }) }) })];

export const taskOffersIsolation = (pi: Pick<ExtensionAPI, "getAllTools">): boolean => {
	if (typeof pi.getAllTools !== "function") return false;
	return pi.getAllTools().some(({ name, parameters }) => {
		if (name !== "task") return false;
		const schema = typeof parameters === "function" ? parameters.toJsonSchema() : parameters;
		return isolatedParameterShapes.some((shape) => shape.safeParse(schema).success);
	});
};

export type IsolationCandidate = {
	readonly index: number;
	readonly label: string;
	readonly prompt: string;
	readonly agent: string | undefined;
	readonly isolated: boolean;
	readonly explicitShared: boolean;
};

type Writer = { readonly index: number; readonly label: string; readonly candidate: IsolationCandidate };

type InFlightCall = { readonly writerIndices: ReadonlySet<number>; readonly labels: readonly string[] };

type SessionState = {
	readonly inFlight: Map<string, InFlightCall>;
	readonly sharedAgentIds: Set<string>;
	readonly remindedPrompts: BoundedSet;
};

const freshState = (): SessionState => ({ inFlight: new Map(), sharedAgentIds: new Set(), remindedPrompts: new BoundedSet() });

const states = new WeakMap<AgentSession, SessionState>();
let fallbackState = freshState();

function stateOf(ctx: ExtensionContext): SessionState {
	const session = callerSession(ctx);
	if (!session) return fallbackState;
	let current = states.get(session);
	if (!current) {
		current = freshState();
		states.set(session, current);
	}
	return current;
}

export function resetIsolationState(ctx: ExtensionContext): void {
	const session = callerSession(ctx);
	if (session) states.set(session, freshState());
	else fallbackState = freshState();
}

export function clearInFlightWriters(ctx: ExtensionContext): void {
	stateOf(ctx).inFlight.clear();
}

const quoted = (label: string): string => `\`${label}\``;

export type DispatchSurface = "task" | "fork_task";

const renderReminder = (
	surface: DispatchSurface,
	unreminded: readonly string[],
	inFlight: readonly string[],
	running: readonly string[],
): string => {
	const agents = [
		...inFlight.map((label) => `${quoted(label)} (dispatched earlier in this message)`),
		...running.map((id) => `${quoted(id)} (already running)`),
		...unreminded.map(quoted),
	];
	const fixLine =
		surface === "fork_task"
			? 'Re-dispatch the writers with `workspace: "isolated_from_caller"`. For an item that only researches, set `workspace: "shared"` to keep it shared.'
			: "Re-dispatch the writers with `isolated: true`. For an item that only researches, set `isolated: false` to keep it shared.";
	return [
		`Not dispatched — a reminder, not a rule. This call would leave write-capable agents sharing this working directory without isolation: ${agents.join(", ")}. Agents sharing a checkout can overwrite each other's work.`,
		fixLine,
		"Each prompt is reminded once: re-dispatching these same prompts unchanged runs them as written.",
	].join("\n");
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
): Promise<readonly Writer[]> {
	if (candidates.every((candidate) => candidate.isolated)) return [];
	const { agents } = await discoverAgents(cwd, os.homedir(), session?.effectiveExtensionRoots);
	const available = [...agents, ...(session?.getSessionAgents() ?? [])];
	const writers = await Promise.all(
		candidates.map(async (candidate): Promise<readonly Writer[]> => {
			if (candidate.isolated) return [];
			const name = candidate.agent?.trim();
			const readOnly = await isReadOnlyRole(name ? getAgent(available, name) : undefined);
			return readOnly ? [] : [{ index: candidate.index, label: candidate.label, candidate }];
		}),
	);
	return writers.flat();
}

function pruneFinishedAgents(state: SessionState, ctx: ExtensionContext): readonly string[] {
	const snapshot = typeof ctx.getAsyncJobSnapshot === "function" ? ctx.getAsyncJobSnapshot() : undefined;
	const running = new Set((snapshot?.running ?? []).filter((job) => job.type === "task").map((job) => job.id));
	for (const id of state.sharedAgentIds) if (!running.has(id)) state.sharedAgentIds.delete(id);
	return [...state.sharedAgentIds];
}

export async function checkSharedWriters(options: {
	readonly pi: ExtensionAPI;
	readonly ctx: ExtensionContext;
	readonly toolCallId: string;
	readonly surface: DispatchSurface;
	readonly candidates: readonly IsolationCandidate[];
}): Promise<string | null> {
	const { pi, ctx, toolCallId, surface, candidates } = options;
	if (!taskOffersIsolation(pi)) return null;
	const cwd = ctx.cwd ?? ctx.sessionManager?.getCwd?.() ?? callerSession(ctx)?.sessionManager.getCwd?.();
	if (!cwd) return null;
	try {
		await getRepoRoot(cwd);
	} catch {
		return null;
	}
	const writers = await sharedWriters(candidates, cwd, callerSession(ctx));
	if (writers.length === 0) return null;

	const state = stateOf(ctx);
	const unreminded = writers
		.filter(({ candidate }) => !candidate.explicitShared)
		.map(({ label, candidate }) => ({
			label,
			hash: createHash("sha256").update(candidate.prompt).digest("hex"),
		}))
		.filter(({ hash }) => !state.remindedPrompts.has(hash));
	const inFlight = [...state.inFlight.values()].flatMap((call) => call.labels);
	const running = pruneFinishedAgents(state, ctx);
	if (unreminded.length > 0 && writers.length + inFlight.length + running.length >= 2) {
		for (const { hash } of unreminded) state.remindedPrompts.add(hash);
		const labels = unreminded.map(({ label }) => label);
		pi.logger.info("isolation-nudge reminder: blocked shared-checkout dispatch", {
			surface,
			unreminded: labels,
			inFlightSharedWriters: inFlight,
			runningSharedWriters: running,
		});
		return renderReminder(surface, labels, inFlight, running);
	}
	state.inFlight.set(toolCallId, {
		writerIndices: new Set(writers.map(({ index }) => index)),
		labels: writers.map(({ label }) => label),
	});
	return null;
}

export function settleSharedWriters(ctx: ExtensionContext, toolCallId: string, isError: boolean, details: unknown): void {
	const state = stateOf(ctx);
	const call = state.inFlight.get(toolCallId);
	if (call === undefined) return;
	state.inFlight.delete(toolCallId);
	if (isError) return;
	for (const spawn of spawnProgress(details)) {
		if (call.writerIndices.has(spawn.index)) state.sharedAgentIds.add(spawn.id);
	}
}
