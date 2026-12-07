import type {
	AgentSession,
	AgentToolResult,
	AgentToolUpdateCallback,
	BeforeSubagentSpawnEvent,
	BeforeSubagentSpawnEventResult,
	ExtensionAPI,
	ExtensionContext,
	TaskItem,
	ToolDefinition,
} from "@oh-my-pi/pi-coding-agent";
import { cfgTaskMaxRecursionDepth } from "@oh-my-pi/pi-coding-agent/task/settings";
import type { TaskToolDetails } from "@oh-my-pi/pi-coding-agent/task/task-details";
import { cfgAsyncEnabled } from "@oh-my-pi/pi-coding-agent/tools/settings";
import { applyActiveTools } from "../../omomp-shared/active-tools.ts";
import { tr } from "../../omomp-shared/i18n.ts";
import { omompTool } from "../../omomp-shared/tool-entry.ts";
import { callerSession } from "../_shared/caller-session.ts";
import { errorText } from "../_shared/errors.ts";
import { ORCHESTRATOR_AGENT } from "../_shared/orchestrator.ts";
import { assignmentOf, paramsSchema, solutionSpaceOf } from "./brief.ts";
import { orchestratorContext, runSwarmPreflight, runtimeEnvironmentLines } from "./preflight.ts";
import { readDelegation } from "./settings.ts";
import { type Delegation, mainToolSet, orchestrationRoom, SWARM_TOOL } from "./tools.ts";
import { DESCRIPTION, docTopics, registerSwarmTopics } from "./topics.ts";

type Orchestration =
	| { readonly kind: "starting"; readonly started: Promise<string | undefined> }
	| { readonly kind: "started"; readonly id: string };

type Orchestrations = WeakMap<AgentSession, Orchestration>;

const startedText = (id: string): string =>
	[
		`Orchestrator \`${id}\` is running in the background with this brief. Its result arrives on its own as a follow-up message; until then talk with the user or end your turn.`,
		`Watch it at agent://${id} and history://${id}. Send it a new goal, a correction or an answer with \`write agent://${id}\`; do not call \`${SWARM_TOOL}\` again for this work.`,
	].join("\n");

const busyText = (id: string): string =>
	`orchestrator \`${id}\` is still running this session's work, and a session has one orchestrator at a time. Give it the new goal or change with \`write agent://${id}\`; its result arrives on its own.`;

async function runningOrchestrator(orchestrations: Orchestrations, parent: AgentSession): Promise<string | undefined> {
	const current = orchestrations.get(parent);
	if (current === undefined) return undefined;
	const id = current.kind === "started" ? current.id : await current.started;
	if (id !== undefined && parent.asyncJobManager?.getJob(id)?.status === "running") return id;
	if (orchestrations.get(parent) === current) orchestrations.delete(parent);
	return undefined;
}

const depthProblem = (maxRecursionDepth: number, depth: number): string =>
	`the orchestrator dispatches subagents of its own, so \`task.maxRecursionDepth\` must be ${depth + 2} or more, or -1 (unlimited); it is ${maxRecursionDepth}`;

type Report = "notify" | "quiet";

async function mainDelegation(pi: ExtensionAPI, ctx: ExtensionContext, report: Report): Promise<Delegation | undefined> {
	if (ctx.agent.kind !== "main") return undefined;
	const session = callerSession(ctx);
	if (!session) return undefined;
	const delegation = await readDelegation(ctx);
	if (delegation === "direct") return delegation;
	const maxRecursionDepth = cfgTaskMaxRecursionDepth.get(session.settings);
	if (orchestrationRoom(maxRecursionDepth, ctx.agent.depth)) return delegation;
	if (report === "notify") {
		const problem = `omp-subagent-ng: swarm mode is off for this session: ${depthProblem(maxRecursionDepth, ctx.agent.depth)}`;
		pi.logger.warn(problem);
		if (ctx.hasUI) ctx.ui.notify(problem, "warning");
	}
	return "direct";
}

async function alignMainTools(pi: ExtensionAPI, ctx: ExtensionContext, report: Report): Promise<Delegation | undefined> {
	const delegation = await mainDelegation(pi, ctx, report);
	if (delegation === undefined) return undefined;
	const registered = new Set(pi.getAllTools().map((tool) => tool.name));
	const next = mainToolSet(pi.getActiveTools(), registered, delegation);
	if (next !== undefined) await applyActiveTools(pi, next);
	return delegation;
}

const nestedReason = `\`${ORCHESTRATOR_AGENT}\` is started only by the main agent's \`${SWARM_TOOL}\` tool. Dispatch the work itself with \`task\` (an agent such as a task tier), \`fork_task\` or \`flow\`.`;

async function guardSpawn(
	pi: ExtensionAPI,
	event: BeforeSubagentSpawnEvent,
	ctx: ExtensionContext,
): Promise<BeforeSubagentSpawnEventResult | undefined> {
	if (ctx.agent.kind !== "main") return event.agent === ORCHESTRATOR_AGENT ? { block: true, reason: nestedReason } : undefined;
	if (event.agent === ORCHESTRATOR_AGENT || (await mainDelegation(pi, ctx, "quiet")) !== "swarm") return undefined;
	return {
		block: true,
		reason: `In swarm mode the main agent does not start \`${event.agent}\` itself: hand the work to the orchestrator with \`${SWARM_TOOL}\`, or message the running one with \`write agent://<id>\`.`,
	};
}

async function executeSwarm(
	pi: ExtensionAPI,
	orchestrations: Orchestrations,
	toolCallId: string,
	rawParams: unknown,
	signal: AbortSignal | undefined,
	onUpdate: AgentToolUpdateCallback<unknown> | undefined,
	ctx: ExtensionContext,
): Promise<AgentToolResult<unknown>> {
	const fail = (text: string) => ({ content: [{ type: "text" as const, text: `${SWARM_TOOL}: ${text}` }], isError: true });
	try {
		const brief = paramsSchema.parse(rawParams);
		const parent = callerSession(ctx);
		if (!parent) return fail(`agent \`${ctx.agent.id}\` has no session in the agent registry.`);
		const maxRecursionDepth = cfgTaskMaxRecursionDepth.get(parent.settings);
		if (!orchestrationRoom(maxRecursionDepth, ctx.agent.depth)) return fail(`${depthProblem(maxRecursionDepth, ctx.agent.depth)}.`);
		if (!parent.asyncJobManager || cfgAsyncEnabled.get(parent.settings) !== true) {
			return fail("the orchestrator runs as a background job; this session has `async.enabled` off.");
		}
		const taskTool = parent.getToolByName("task");
		if (!taskTool) return fail("the `task` tool is not registered in this session.");
		const running = await runningOrchestrator(orchestrations, parent);
		if (running !== undefined) return fail(busyText(running));
		const cwd = ctx.cwd ?? parent.sessionManager.getCwd();
		const hasForkTask = parent.getToolByName("fork_task") !== undefined;
		const preflight = await runSwarmPreflight(cwd, hasForkTask);
		const item: TaskItem = {
			name: brief.name ?? "Swarm",
			agent: ORCHESTRATOR_AGENT,
			task: assignmentOf(brief, runtimeEnvironmentLines(preflight, brief.changes)),
			solutionSpace: solutionSpaceOf(brief),
			isolated: false,
		};
		const { promise, resolve } = Promise.withResolvers<string | undefined>();
		const starting: Orchestration = { kind: "starting", started: promise };
		orchestrations.set(parent, starting);
		let id: string | undefined;
		try {
			const result = await taskTool.execute(
				toolCallId,
				{ context: orchestratorContext(preflight.hasForkTask), tasks: [item] },
				signal,
				onUpdate,
			);
			const details: TaskToolDetails | undefined = result.details;
			id = result.isError ? undefined : details?.async?.jobId;
			if (id === undefined) return result;
			return { ...result, content: [{ type: "text", text: startedText(id) }] };
		} finally {
			if (orchestrations.get(parent) === starting) {
				if (id === undefined) orchestrations.delete(parent);
				else orchestrations.set(parent, { kind: "started", id });
			}
			resolve(id);
		}
	} catch (error) {
		if (signal?.aborted) throw error;
		pi.logger.warn(`${SWARM_TOOL}: starting the orchestrator failed`, { error: errorText(error) });
		return fail(errorText(error));
	}
}

export default function swarm(pi: ExtensionAPI): void {
	registerSwarmTopics();
	const tool: ToolDefinition<typeof paramsSchema> & { docTopics(): Readonly<Record<string, string>> } = {
		name: SWARM_TOOL,
		label: tr("Swarm", "编排"),
		description: DESCRIPTION,
		loadMode: "essential",
		defaultInactive: true,
		parameters: paramsSchema,
		docTopics,
		execute: executeSwarm.bind(null, pi, new WeakMap()),
	};
	pi.registerTool(omompTool(tool));
	const align = (ctx: ExtensionContext, report: Report): Promise<Delegation | undefined> =>
		alignMainTools(pi, ctx, report).catch((error: unknown) => {
			const problem = `omp-subagent-ng: applying the delegation setting failed: ${errorText(error)}`;
			pi.logger.warn(problem);
			if (ctx.hasUI) ctx.ui.notify(problem, "error");
			return undefined;
		});
	pi.on("before_subagent_spawn", (event, ctx) => guardSpawn(pi, event, ctx));
	pi.on("session_start", async (_event, ctx) => {
		await align(ctx, "notify");
	});
	pi.on("session_switch", async (_event, ctx) => {
		await align(ctx, "notify");
	});
	pi.on("before_agent_start", async (_event, ctx) => {
		await align(ctx, "quiet");
		return undefined;
	});
}
