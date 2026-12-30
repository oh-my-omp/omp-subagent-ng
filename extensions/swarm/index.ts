import type {
	AgentSession,
	AgentToolResult,
	AgentToolUpdateCallback,
	ExtensionAPI,
	ExtensionContext,
	TaskItem,
	ToolDefinition,
} from "@oh-my-pi/pi-coding-agent";
import { cfgDisabledExtensions } from "@oh-my-pi/pi-coding-agent/extensibility/settings";
import type { TaskToolDetails } from "@oh-my-pi/pi-coding-agent/task/task-details";
import { applyActiveTools } from "../../omomp-shared/active-tools.ts";
import { tr } from "../../omomp-shared/i18n.ts";
import { omompTool } from "../../omomp-shared/tool-entry.ts";
import { gated } from "../_shared/activation.ts";
import { callerSession } from "../_shared/caller-session.ts";
import { errorText } from "../_shared/errors.ts";
import { offerInternalSkills, publishRoster } from "../_shared/internal-root.ts";
import { depthProblem } from "../_shared/orchestration-room.ts";
import { ORCHESTRATOR_AGENT, SWARM_MESSAGE_TOOL, SWARM_TOOL } from "../_shared/orchestrator.ts";
import type { SessionScope } from "../_shared/session-scope.ts";
import { type BoundaryVerdict, checkOrchestratorEval, evaluateToolCallBoundary, isTerminalYieldInput } from "./boundary.ts";
import { assignmentOf, type Brief, paramsSchema, solutionSpaceOf } from "./brief.ts";
import { evaluateOrchestratorConflicts, formatConflictReport, formatKilledNotice } from "./conflict.ts";
import { handBackVerdict } from "./hand-back.ts";
import { executeSwarmMessage, swarmMessageParamsSchema } from "./messages.ts";
import { installModelGuard } from "./model-guard.ts";
import { orchestratorContext, runSwarmPreflight, runtimeEnvironmentLines } from "./preflight.ts";
import { mainToolSet, orchestratorToolSet } from "./tools.ts";
import { DESCRIPTION, docTopics, MESSAGE_DESCRIPTION, messageDocTopics, registerSwarmTopics } from "./topics.ts";

const FORK_TASK_EXTENSION = "extension-module:fork-task";

type SwarmState = {
	readonly briefs: WeakMap<AgentSession, Map<string, Brief>>;
	readonly queues: WeakMap<AgentSession, Promise<void>>;
	readonly inFlightDeliveries: Set<string>;
};

function createSwarmState(): SwarmState {
	return { briefs: new WeakMap(), queues: new WeakMap(), inFlightDeliveries: new Set() };
}

function briefsFor(state: SwarmState, parent: AgentSession): Map<string, Brief> {
	let map = state.briefs.get(parent);
	if (map === undefined) {
		map = new Map();
		state.briefs.set(parent, map);
	}
	return map;
}

async function serialized<T>(state: SwarmState, parent: AgentSession, run: () => Promise<T>): Promise<T> {
	const previous = state.queues.get(parent) ?? Promise.resolve();
	const { promise, resolve } = Promise.withResolvers<void>();
	const tail = previous.then(() => promise);
	state.queues.set(parent, tail);
	await previous;
	try {
		return await run();
	} finally {
		resolve();
		if (state.queues.get(parent) === tail) state.queues.delete(parent);
	}
}

const startedText = (id: string, killedNotice: string): string => {
	const lines = [
		`Orchestrator \`${id}\` is running in the background with this brief. Its result arrives on its own as a follow-up message; until then talk with the user or end your turn.`,
		`Watch it at agent://${id} and history://${id}. Send typed updates (\`answer\`, \`scope_change\`, \`fact\`, \`check_in\`, \`wrap_up\`, \`stop\`) with \`${SWARM_MESSAGE_TOOL}\`; never message its children directly.`,
	];
	if (killedNotice !== "") lines.push(killedNotice);
	return lines.join("\n");
};

type Report = "notify" | "quiet";

async function alignMain(pi: ExtensionAPI, ctx: ExtensionContext, report: Report): Promise<void> {
	const session = callerSession(ctx);
	if (session !== undefined) await publishRoster(session);
	const problem = depthProblem(ctx);
	if (problem !== undefined && report === "notify") {
		const notice = `omp-subagent-ng: \`${SWARM_TOOL}\` is off in this session: ${problem}`;
		pi.logger.warn(notice);
		if (ctx.hasUI) ctx.ui.notify(notice, "warning");
	}
	const next = mainToolSet(pi.getActiveTools(), problem === undefined);
	if (next !== undefined) await applyActiveTools(pi, next);
}

async function alignOrchestrator(pi: ExtensionAPI, ctx: ExtensionContext): Promise<void> {
	const session = callerSession(ctx);
	if (session !== undefined) await offerInternalSkills(session);
	const next = orchestratorToolSet(pi.getActiveTools());
	if (next !== undefined) await applyActiveTools(pi, next);
}

async function executeSwarm(
	pi: ExtensionAPI,
	state: SwarmState,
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
		const noRoom = depthProblem(ctx);
		if (noRoom !== undefined) return fail(`${noRoom}.`);
		if (!parent.asyncJobManager) {
			return fail("the orchestrator runs as a background job; this session has no background job manager.");
		}
		const taskTool = parent.getToolByName("task");
		if (!taskTool) return fail("the `task` tool is not registered in this session.");

		return await serialized(state, parent, async () => {
			if (signal?.aborted) throw signal.reason ?? new Error("aborted");
			const briefs = briefsFor(state, parent);
			const conflict = await evaluateOrchestratorConflicts(ctx, parent, brief, briefs, signal);
			if (conflict.kind === "conflict") {
				return fail(formatConflictReport(conflict.related, conflict.uncertain, conflict.killed));
			}

			const cwd = ctx.cwd ?? parent.sessionManager.getCwd();
			const hasForkTask = !cfgDisabledExtensions.get(parent.settings).includes(FORK_TASK_EXTENSION);
			const preflight = await runSwarmPreflight(cwd, hasForkTask, parent.effectiveExtensionRoots);
			const item: TaskItem = {
				name: brief.name ?? "Swarm",
				agent: ORCHESTRATOR_AGENT,
				task: assignmentOf(brief, runtimeEnvironmentLines(preflight, brief.changes)),
				solutionSpace: solutionSpaceOf(brief),
				isolated: false,
			};
			const result = await taskTool.execute(
				toolCallId,
				{ context: orchestratorContext(preflight.hasForkTask), tasks: [item] },
				signal,
				onUpdate,
			);
			const details: TaskToolDetails | undefined = result.details;
			const id = result.isError ? undefined : details?.async?.jobId;
			if (id === undefined) return result;
			briefs.set(id, brief);
			return { ...result, content: [{ type: "text", text: startedText(id, formatKilledNotice(conflict.killed)) }] };
		});
	} catch (error) {
		if (signal?.aborted) throw error;
		pi.logger.warn(`${SWARM_TOOL}: starting the orchestrator failed`, { error: errorText(error) });
		return fail(errorText(error));
	}
}

async function orchestratorVerdict(toolName: string, input: unknown, ctx: ExtensionContext): Promise<BoundaryVerdict> {
	if (ctx.agent.name !== ORCHESTRATOR_AGENT) return { kind: "allow" };
	if (toolName === "eval") return checkOrchestratorEval(input);
	if (toolName === "yield" && isTerminalYieldInput(input)) return handBackVerdict(ctx);
	return { kind: "allow" };
}

export default gated((pi, scope) => {
	installSwarm(pi, scope);
});

function registerSwarmTools(pi: ExtensionAPI, state: SwarmState): void {
	registerSwarmTopics();
	const swarmTool: ToolDefinition<typeof paramsSchema> & { docTopics(): Readonly<Record<string, string>> } = {
		name: SWARM_TOOL,
		label: tr("Swarm", "编排"),
		description: DESCRIPTION,
		loadMode: "essential",
		defaultInactive: true,
		parameters: paramsSchema,
		docTopics,
		execute: executeSwarm.bind(null, pi, state),
	};
	const messageTool: ToolDefinition<typeof swarmMessageParamsSchema> & { docTopics(): Readonly<Record<string, string>> } = {
		name: SWARM_MESSAGE_TOOL,
		label: tr("Swarm Message", "编排消息"),
		description: MESSAGE_DESCRIPTION,
		loadMode: "essential",
		defaultInactive: true,
		parameters: swarmMessageParamsSchema,
		docTopics: messageDocTopics,
		execute: (toolCallId, rawParams, signal, onUpdate, ctx) =>
			executeSwarmMessage(state.briefs, state.inFlightDeliveries, toolCallId, rawParams, signal, onUpdate, ctx),
	};
	pi.registerTool(omompTool(swarmTool));
	pi.registerTool(omompTool(messageTool));
}

export function installSwarm(pi: ExtensionAPI, scope: SessionScope): void {
	const state = createSwarmState();
	if (scope === "main") registerSwarmTools(pi, state);
	installModelGuard(pi, scope);

	const align = async (ctx: ExtensionContext, report: Report): Promise<void> => {
		try {
			if (scope === "main") await alignMain(pi, ctx, report);
			else if (ctx.agent.name === ORCHESTRATOR_AGENT) await alignOrchestrator(pi, ctx);
		} catch (error) {
			const problem = `omp-subagent-ng: setting up this session's tools failed: ${errorText(error)}`;
			pi.logger.warn(problem);
			if (ctx.hasUI) ctx.ui.notify(problem, "error");
		}
	};

	pi.on("tool_call", async (event, ctx) => {
		if (event.toolName === "write" && state.inFlightDeliveries.has(event.toolCallId)) return undefined;
		const swarmOffered = scope === "main" && depthProblem(ctx) === undefined;
		const boundary = evaluateToolCallBoundary(event.toolName, event.input, ctx, swarmOffered);
		const verdict = boundary.kind === "allow" ? await orchestratorVerdict(event.toolName, event.input, ctx) : boundary;
		return verdict.kind === "block" ? { block: true, reason: verdict.reason } : undefined;
	});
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
