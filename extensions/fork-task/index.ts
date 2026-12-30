import * as fs from "node:fs/promises";
import * as path from "node:path";
import { z } from "@oh-my-pi/omptype/zod";
import type {
	AgentSession,
	AgentToolResult,
	AgentToolUpdateCallback,
	BeforeAgentStartEvent,
	BeforeSubagentSpawnEvent,
	BeforeSubagentSpawnEventResult,
	ExtensionAPI,
	ExtensionContext,
	SessionShutdownEvent,
	TaskItem,
	ToolDefinition,
} from "@oh-my-pi/pi-coding-agent";
import { generateTaskName, sanitizeAgentId } from "@oh-my-pi/pi-coding-agent/task/name-generator";
import { cfgTaskMaxRecursionDepth } from "@oh-my-pi/pi-coding-agent/task/settings";
import { attachRequestHead } from "../../omomp-shared/request-head.ts";
import { omompTool } from "../../omomp-shared/tool-entry.ts";
import { gated } from "../_shared/activation.ts";
import { callerSession } from "../_shared/caller-session.ts";
import { createDispatchJudge, type DispatchAsk, type DispatchJudge, extensionLogger } from "../_shared/dispatch-gates.ts";
import { errorText } from "../_shared/errors.ts";
import type { ForkItem } from "../_shared/fork-item.ts";
import { replicaFilePath } from "../_shared/fork-replica.ts";
import { type IsolationCandidate, isolationAvailable, refuseSharedWriters } from "../_shared/isolation-gate.ts";
import { routeSpawn } from "../_shared/model-admission.ts";
import { FORK_AGENT } from "../_shared/orchestrator.ts";
import { sessionArtifactsDir } from "../_shared/session-files.ts";
import { type ForkWorkspace, resolveForkWorkspace } from "../_shared/workspace.ts";
import { type ForkTaskFailure, forkTaskLabel, renderForkTaskCall, renderForkTaskResult } from "./render.ts";
import { applyReplica, type ContextLoad, captureReplica, observeRequests } from "./replica.ts";
import { readReplicaFile, writeReplicaFile } from "./replica-file.ts";
import { ANTIGRAVITY_PROVIDER, type ModelKey, type RoleResolver, roleResolver } from "./role.ts";
import { DESCRIPTION, paramsSchema } from "./schema.ts";
import { type ForkSource, resolveSource, resolveSourceAgent } from "./source.ts";
import { serveSources } from "./source-channel.ts";
import {
	allocatedFrom,
	claimsName,
	discardBaseline,
	discardPending,
	moveFile,
	type PendingFork,
	type PreparedBaseline,
	prepareForkBaseline,
	stageFork,
	stageForkFromBaseline,
} from "./stage.ts";
import { registerSubagentProgress } from "./subagent-progress.ts";
import { docTopics, registerForkTaskTopics } from "./topics.ts";

const progressSchema = z.object({ progress: z.array(z.object({ index: z.number(), id: z.string() }).passthrough()) }).passthrough();

type ForkTaskRuntime = {
	readonly pi: ExtensionAPI;
	readonly pending: PendingFork[];
	readonly dispatchJudge: DispatchJudge;
};

async function beforeSubagentSpawn(
	rt: ForkTaskRuntime,
	event: BeforeSubagentSpawnEvent,
	ctx: ExtensionContext,
): Promise<BeforeSubagentSpawnEventResult | undefined> {
	if (event.invocationKind !== "task" || event.agent !== FORK_AGENT || !event.spawnKey) return;
	const callerFile = ctx.sessionManager.getSessionFile();
	if (!callerFile) return;
	const artifactsDir = sessionArtifactsDir(callerFile);
	const spawnKey = event.spawnKey;
	const segment = spawnKey.slice(spawnKey.lastIndexOf(".") + 1);
	const forks = rt.pending.filter((p) => p.artifactsDir === artifactsDir);
	const entry = forks.find((p) => p.name === segment) ?? forks.find((p) => allocatedFrom(segment, p.name));
	if (!entry) return;
	const target = path.join(artifactsDir, `${spawnKey}.jsonl`);
	try {
		const caller = callerSession(ctx);
		if (!caller) throw new Error(`agent \`${ctx.agent.id}\` has no session in the agent registry`);
		const spawn = entry.model === undefined ? undefined : routeSpawn(caller, event, entry.model);
		if (spawn?.block) {
			await discardPending(rt.pending, entry);
			return spawn;
		}
		const occupied = await fs.access(target).then(
			() => true,
			() => false,
		);
		if (occupied) {
			await discardPending(rt.pending, entry);
			return { block: true, reason: `fork_task: ${target} already exists; refusing to overwrite it.` };
		}
		await fs.mkdir(artifactsDir, { recursive: true });
		await moveFile(entry.staging, target);
		await discardPending(rt.pending, entry);
		await writeReplicaFile(replicaFilePath(target), entry.replica);
		return spawn;
	} catch (error) {
		rt.pi.logger.warn("fork_task: preparing the child conversation failed", { error: errorText(error) });
		return { block: true, reason: `fork_task: preparing the child conversation failed: ${errorText(error)}` };
	}
}

function refuseModelCalls(session: AgentSession, reason: string): void {
	session.agent.addBeforeModelCallHook(() => {
		throw new Error(reason);
	});
}

type ForkSourceRuntime = {
	readonly pi: ExtensionAPI;
	readonly warn: (message: string, error: unknown) => void;
	readonly cloned: WeakSet<AgentSession>;
};

async function beforeAgentStart(rt: ForkSourceRuntime, _event: BeforeAgentStartEvent, ctx: ExtensionContext): Promise<void> {
	const session = callerSession(ctx);
	if (!session || rt.cloned.has(session)) return;
	const file = ctx.sessionManager.getSessionFile();
	try {
		observeRequests(session, rt.warn);
		const replica = file ? await readReplicaFile(replicaFilePath(file)) : undefined;
		if (!replica) {
			if (ctx.agent.name === FORK_AGENT) {
				throw new Error("the fork's request snapshot is no longer available; create a fresh fork from the parent");
			}
			return;
		}
		applyReplica(session, replica);
		rt.cloned.add(session);
	} catch (error) {
		const reason = `fork_task: preparing request replication failed: ${errorText(error)}`;
		rt.pi.logger.warn(reason);
		refuseModelCalls(session, reason);
	}
}

async function discardAll(rt: ForkTaskRuntime, entries: readonly PendingFork[]): Promise<void> {
	for (const entry of entries) {
		try {
			await discardPending(rt.pending, entry);
		} catch (error) {
			rt.pi.logger.warn("fork_task: cleaning up the staged conversation failed", { error: errorText(error) });
		}
	}
}

async function sessionShutdown(rt: ForkTaskRuntime, _event: SessionShutdownEvent, ctx: ExtensionContext): Promise<void> {
	const parentFile = ctx.sessionManager.getSessionFile();
	if (!parentFile) return;
	const artifactsDir = sessionArtifactsDir(parentFile);
	await discardAll(
		rt,
		rt.pending.filter((p) => p.artifactsDir === artifactsDir),
	);
}

type PreparedItem = {
	readonly item: ForkItem;
	readonly source: ForkSource;
	readonly role: Extract<Awaited<ReturnType<RoleResolver>>, { readonly kind: "none" | "role" }>;
	readonly outputSchema: unknown;
	readonly capture: Omit<ReturnType<typeof captureReplica>, "response">;
	readonly response: number | undefined;
	readonly name: string;
	readonly workspace: ForkWorkspace;
	readonly shake: Shake;
};

type Shake = { readonly kind: "none" } | { readonly kind: "requested" } | { readonly kind: "forced"; readonly reason: string };

const FORCED_SHAKE_SHARE = 0.55;

function shakeFor(requested: boolean | undefined, load: ContextLoad): Shake {
	if (requested === true) return { kind: "requested" };
	switch (load.kind) {
		case "unmeasured":
			return { kind: "none" };
		case "measured":
			return load.tokens < load.compactAt * FORCED_SHAKE_SHARE
				? { kind: "none" }
				: {
						kind: "forced",
						reason: `the source holds ${load.tokens} context tokens, ${Math.round((load.tokens / load.compactAt) * 100)}% of its ${load.compactAt}-token auto-compact limit`,
					};
	}
}

function shakeNote(shake: Shake, summary: string): string {
	switch (shake.kind) {
		case "none":
		case "requested":
			return summary;
		case "forced":
			return `shake forced because ${shake.reason}; ${summary}`;
	}
}

type Staged = { readonly entry: PendingFork; readonly task: TaskItem; readonly note: string | undefined };

const CALLS_UNDECLARED_TOOLS: Readonly<Record<string, true>> = {
	"claude-opus-5-6": true,
	"claude-opus-5-5": true,
	"claude-haiku-5-5": true,
};

function assertCanYield(source: ForkSource, model: ModelKey | undefined): void {
	const { request } = source.request;
	if (request.context.tools?.some((tool) => tool.name === "yield")) return;
	if (model !== undefined && (model.provider === ANTIGRAVITY_PROVIDER || CALLS_UNDECLARED_TOOLS[model.id] === true)) return;
	const doubt =
		model === undefined
			? "the role's model could not be resolved"
			: `\`${model.id}\` is not known to call a tool its list does not declare`;
	throw new Error(
		`a fork keeps the source's tool list, which does not declare \`yield\`, and ${doubt}, so it could not hand in its result; dispatch it with \`task\` instead and put the needed background into the assignment.`,
	);
}

type Batch = {
	readonly ctx: ExtensionContext;
	readonly parent: AgentSession;
	readonly parentFile: string;
	readonly artifactsDir: string;
	readonly planMode: boolean;
	readonly isolatable: boolean;
	readonly context: string;
	readonly resolveRole: RoleResolver;
};

async function prepareItem(
	rt: ForkTaskRuntime,
	batch: Batch,
	claimed: readonly Pick<PendingFork, "artifactsDir" | "name">[],
	item: ForkItem,
	index: number,
): Promise<PreparedItem> {
	const { artifactsDir, planMode, isolatable } = batch;
	const source = await resolveSource(item.from, batch.parent, batch.parentFile, batch.ctx.agent.name);
	if (source.kind === "error") throw new Error(source.message);
	const role = await batch.resolveRole(item.agent?.trim());
	if (role.kind === "error") throw new Error(role.message);
	assertCanYield(source, role.kind === "role" ? role.resolved : source.request.request.model);
	const outputSchema = item.outputSchema ?? (role.kind === "role" ? role.output : undefined);
	const { response, ...capture } = captureReplica(
		{ ...source.request, cwd: source.cwd },
		{ inheritReasoning: role.kind === "none" && item.effort === undefined },
	);
	const requested = sanitizeAgentId(item.name);
	const occupied = [...rt.pending, ...claimed];
	let name = requested ?? generateTaskName();
	while (requested === undefined && claimsName(occupied, artifactsDir, name)) name = generateTaskName();
	if (claimsName(occupied, artifactsDir, name)) {
		throw new Error(`a fork named \`${name}\` of this session is still being dispatched; give tasks[${index}] another \`name\`.`);
	}
	const workspace = resolveForkWorkspace(item.workspace, isolatable, planMode);
	return { item, source, role, outputSchema, capture, response, name, workspace, shake: shakeFor(item.shake, source.request.load) };
}

async function stagePrepared(batch: Batch, prepared: PreparedItem, baseline: PreparedBaseline | undefined): Promise<Staged> {
	const { ctx, parent, artifactsDir, planMode } = batch;
	const { item, source, role, outputSchema, capture, response, name, workspace, shake } = prepared;
	const shaken = shake.kind !== "none";
	const { staging, notice, shakeSummary } = baseline
		? await stageForkFromBaseline(parent, artifactsDir, source, baseline.baseline, workspace)
		: await stageFork(ctx, parent, artifactsDir, source, { shake: shaken, workspace });
	return {
		entry: {
			name,
			artifactsDir,
			staging,
			replica: {
				...capture,
				...(source.sourceAgent !== undefined ? { sourceAgent: source.sourceAgent } : {}),
				replay: shaken ? { kind: "own" } : { kind: "prefix", response, notice },
			},
			model: role.kind === "role" ? role.model : capture.sourceModel,
		},
		task: {
			name,
			task: [role.kind === "role" ? role.block : "", batch.context.trim(), item.task].filter((part) => part.length > 0).join("\n\n"),
			agent: FORK_AGENT,
			...(planMode ? {} : { isolated: workspace.kind !== "shared" }),
			...(item.effort !== undefined ? { effort: item.effort } : {}),
			...(outputSchema !== undefined ? { outputSchema } : {}),
			...(item.schemaMode !== undefined
				? { schemaMode: item.schemaMode }
				: item.outputSchema !== undefined
					? { schemaMode: "strict" as const }
					: {}),
		},
		note: shakeSummary && `${name}: ${shakeNote(shake, shakeSummary)}`,
	};
}

async function discardBaselines(rt: ForkTaskRuntime, baselines: Iterable<PreparedBaseline>): Promise<void> {
	for (const prepared of baselines) {
		try {
			await discardBaseline(prepared);
		} catch (error) {
			rt.pi.logger.warn("fork_task: cleaning up the shared staging baseline failed", { error: errorText(error) });
		}
	}
}

type IsolationCandidatesResult =
	| { readonly kind: "ok"; readonly candidates: readonly IsolationCandidate[] }
	| { readonly kind: "error"; readonly message: string };

async function isolationCandidates(
	items: readonly ForkItem[],
	isolatable: boolean,
	callerAgent: string,
	parentFile: string,
): Promise<IsolationCandidatesResult> {
	const candidates: IsolationCandidate[] = [];
	for (const [index, item] of items.entries()) {
		const agent = item.agent?.trim();
		const workspace = resolveForkWorkspace(item.workspace, isolatable, false);
		const label = item.name?.trim() || `${agent || "fork_task"} #${index + 1}`;
		const resolved = await resolveSourceAgent(item.from, callerAgent, parentFile);
		if (resolved.kind === "error") return resolved;
		candidates.push({
			label,
			agent: resolved.agent ?? agent,
			isolated: workspace.kind !== "shared",
		});
	}
	return { kind: "ok", candidates };
}

async function executeForkTask(
	rt: ForkTaskRuntime,
	toolCallId: string,
	rawParams: unknown,
	signal: AbortSignal | undefined,
	onUpdate: AgentToolUpdateCallback<unknown> | undefined,
	ctx: ExtensionContext,
): Promise<AgentToolResult<unknown>> {
	const fail = (text: string) => ({
		content: [{ type: "text" as const, text }],
		details: { failure: text } satisfies ForkTaskFailure,
		isError: true,
	});
	const staged: PendingFork[] = [];
	try {
		const params = paramsSchema.parse(rawParams);
		const parent = callerSession(ctx);
		if (!parent) return fail(`fork_task: agent \`${ctx.agent.id}\` has no session in the agent registry.`);
		const maxRecursionDepth = cfgTaskMaxRecursionDepth.get(parent.settings);
		const callerDepth = ctx.agent.depth;
		if (maxRecursionDepth >= 0 && callerDepth >= maxRecursionDepth) {
			return fail(
				`fork_task: reached the maximum dispatch depth (current taskDepth ${callerDepth}, task.maxRecursionDepth ${maxRecursionDepth}); this session cannot dispatch subagents.`,
			);
		}
		const taskTool = parent.getToolByName("task");
		if (!taskTool) return fail("fork_task: the `task` tool is unavailable in this session (recursion depth or settings).");
		if (!parent.asyncJobManager) {
			return fail("fork_task: requires background jobs, and this session has no background job manager.");
		}
		await parent.sessionManager.ensureOnDisk();
		await parent.sessionManager.flush();
		const parentFile = parent.sessionManager.getSessionFile();
		if (!parentFile) return fail("fork_task: forking needs a persisted session.");
		const blocked = await rt.dispatchJudge.inspect({ context: params.context, items: params.tasks }, ctx).catch((error: unknown) => {
			rt.pi.logger.warn("omp-subagent-ng dispatch-judge skipped a fork_task call", { error: errorText(error) });
			return null;
		});
		if (blocked !== null) return fail(blocked);
		const planMode = parent.getPlanModeState?.()?.enabled === true;
		const cwd = parent.sessionManager.getCwd();
		const isolatable = !planMode && (await isolationAvailable(rt.pi, cwd));
		if (!planMode) {
			const candidates = await isolationCandidates(params.tasks, isolatable, ctx.agent.name, parentFile);
			if (candidates.kind === "error") return fail(`fork_task: ${candidates.message}`);
			const refused = await refuseSharedWriters({
				pi: rt.pi,
				ctx,
				cwd,
				surface: "fork_task",
				candidates: candidates.candidates,
			}).catch((error: unknown) => {
				rt.pi.logger.warn("isolation-nudge skipped a fork_task call", { error: errorText(error) });
				return null;
			});
			if (refused !== null) return fail(refused);
		}
		const batch: Batch = {
			ctx,
			parent,
			parentFile,
			artifactsDir: sessionArtifactsDir(parentFile),
			planMode,
			isolatable,
			context: params.context,
			resolveRole: roleResolver(parent),
		};
		const notes: string[] = [];
		const tasks: TaskItem[] = [];
		const baselines = new Map<string, PreparedBaseline>();
		try {
			const preparedItems: PreparedItem[] = [];
			const claimed: Pick<PendingFork, "artifactsDir" | "name">[] = [];
			for (const [index, item] of params.tasks.entries()) {
				const prepared = await prepareItem(rt, batch, claimed, item, index);
				claimed.push({ artifactsDir: batch.artifactsDir, name: prepared.name });
				preparedItems.push(prepared);
			}
			const nonShakeCounts = new Map<string, number>();
			for (const prepared of preparedItems) {
				if (prepared.shake.kind === "none") {
					nonShakeCounts.set(prepared.source.file, (nonShakeCounts.get(prepared.source.file) ?? 0) + 1);
				}
			}
			for (const prepared of preparedItems) {
				let baseline: PreparedBaseline | undefined;
				if (prepared.shake.kind === "none" && (nonShakeCounts.get(prepared.source.file) ?? 0) >= 2) {
					baseline = baselines.get(prepared.source.file);
					if (!baseline) {
						baseline = await prepareForkBaseline(parent, batch.artifactsDir, prepared.source);
						baselines.set(prepared.source.file, baseline);
					}
				}
				const result = await stagePrepared(batch, prepared, baseline);
				staged.push(result.entry);
				rt.pending.push(result.entry);
				tasks.push(result.task);
				if (result.note) notes.push(result.note);
			}
		} catch (error) {
			if (signal?.aborted) throw error;
			throw new Error(`staging the conversation fork failed: ${errorText(error)}`, { cause: error });
		} finally {
			await discardBaselines(rt, baselines.values());
		}

		const result = await taskTool.execute(toolCallId, { context: params.context, tasks }, signal, onUpdate);

		const parsed = progressSchema.safeParse(result.details);
		const scheduled = new Set(parsed.success ? parsed.data.progress.map((p) => p.index) : []);
		for (const [index, entry] of staged.entries()) {
			if (!scheduled.has(index)) await discardPending(rt.pending, entry);
		}

		if (notes.length === 0) return result;
		return {
			...result,
			content: [...result.content, { type: "text" as const, text: `\n[fork_task] ${notes.join("; ")}` }],
		};
	} catch (error) {
		await discardAll(rt, staged);
		if (signal?.aborted) throw error;
		rt.pi.logger.warn("fork_task: executing the conversation fork failed", { error: errorText(error) });
		return fail(`fork_task: ${errorText(error)}`);
	}
}

export function registerForkSource(pi: ExtensionAPI): void {
	const warn = (message: string, error: unknown) => pi.logger.warn(message, { error: errorText(error) });
	serveSources(warn);
	attachRequestHead(pi);
	pi.on("before_agent_start", beforeAgentStart.bind(null, { pi, warn, cloned: new WeakSet() }));
	registerSubagentProgress(pi, warn);
}

export function registerForkTask(pi: ExtensionAPI, dispatchAsk?: DispatchAsk): void {
	registerForkSource(pi);
	const rt: ForkTaskRuntime = {
		pi,
		pending: [],
		dispatchJudge: createDispatchJudge({
			log: extensionLogger(pi),
			logPrefix: "omp-subagent-ng fork_task",
			ask: dispatchAsk,
		}),
	};

	pi.on("before_subagent_spawn", beforeSubagentSpawn.bind(null, rt));
	pi.on("session_shutdown", sessionShutdown.bind(null, rt));

	registerForkTaskTopics();
	const tool: ToolDefinition<typeof paramsSchema> & { docTopics(): Readonly<Record<string, string>> } = {
		name: "fork_task",
		label: forkTaskLabel(),
		description: DESCRIPTION,
		loadMode: "essential",
		parameters: paramsSchema,
		docTopics,
		execute: executeForkTask.bind(null, rt),
		renderCall: (args) => renderForkTaskCall(args),
		renderResult: (result, options) => renderForkTaskResult(result, options),
	};
	pi.registerTool(omompTool(tool));
}

export default gated((pi, scope) => {
	if (scope === "swarm") registerForkTask(pi);
	else registerForkSource(pi);
});
