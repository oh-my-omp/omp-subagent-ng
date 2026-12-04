import type {
	AgentToolResult,
	AgentToolUpdateCallback,
	ExtensionAPI,
	ExtensionContext,
	TaskItem,
	ToolDefinition,
} from "@oh-my-pi/pi-coding-agent";
import { cfgTaskMaxRecursionDepth } from "@oh-my-pi/pi-coding-agent/task/settings";
import { cfgAsyncEnabled } from "@oh-my-pi/pi-coding-agent/tools/settings";
import { applyActiveTools } from "../../omomp-shared/active-tools.ts";
import { tr } from "../../omomp-shared/i18n.ts";
import { omompTool } from "../../omomp-shared/tool-entry.ts";
import { callerSession } from "../_shared/caller-session.ts";
import { errorText } from "../_shared/errors.ts";
import { assignmentOf, ORCHESTRATOR_AGENT, paramsSchema, solutionSpaceOf } from "./brief.ts";
import { readDelegation } from "./settings.ts";
import { mainToolSet, orchestrationRoom, SWARM_TOOL } from "./tools.ts";
import { DESCRIPTION, docTopics, registerSwarmTopics } from "./topics.ts";

const CONTEXT =
	"You orchestrate one goal for the main agent, which is talking with the user. The assignment below is its brief: plan the work, run and check the subagents yourself, and yield the deliverable.";

const depthProblem = (maxRecursionDepth: number, depth: number): string =>
	`the orchestrator dispatches subagents of its own, so \`task.maxRecursionDepth\` must be ${depth + 2} or more, or -1 (unlimited); it is ${maxRecursionDepth}`;

async function alignMainTools(pi: ExtensionAPI, ctx: ExtensionContext): Promise<void> {
	if (ctx.agent.kind !== "main") return;
	const session = callerSession(ctx);
	if (!session) return;
	let delegation = await readDelegation(ctx);
	if (delegation === "swarm") {
		const maxRecursionDepth = cfgTaskMaxRecursionDepth.get(session.settings);
		if (!orchestrationRoom(maxRecursionDepth, ctx.agent.depth)) {
			const problem = `swarm mode is off for this session: ${depthProblem(maxRecursionDepth, ctx.agent.depth)}`;
			pi.logger.warn(`omp-subagent-ng: ${problem}`);
			if (ctx.hasUI) ctx.ui.notify(`omp-subagent-ng: ${problem}`, "warning");
			delegation = "direct";
		}
	}
	const registered = new Set(pi.getAllTools().map((tool) => tool.name));
	const next = mainToolSet(pi.getActiveTools(), registered, delegation);
	if (next !== undefined) await applyActiveTools(pi, next);
}

async function executeSwarm(
	pi: ExtensionAPI,
	toolCallId: string,
	rawParams: unknown,
	signal: AbortSignal | undefined,
	onUpdate: AgentToolUpdateCallback<unknown> | undefined,
	ctx: ExtensionContext,
): Promise<AgentToolResult<unknown>> {
	const fail = (text: string) => ({ content: [{ type: "text" as const, text: `swarm: ${text}` }], isError: true });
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
		const item: TaskItem = {
			name: brief.name ?? "Swarm",
			agent: ORCHESTRATOR_AGENT,
			task: assignmentOf(brief),
			solutionSpace: solutionSpaceOf(brief),
		};
		return await taskTool.execute(toolCallId, { context: CONTEXT, tasks: [item] }, signal, onUpdate);
	} catch (error) {
		if (signal?.aborted) throw error;
		pi.logger.warn("swarm: starting the orchestrator failed", { error: errorText(error) });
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
		execute: executeSwarm.bind(null, pi),
	};
	pi.registerTool(omompTool(tool));
	const align = (ctx: ExtensionContext): Promise<void> =>
		alignMainTools(pi, ctx).catch((error: unknown) => {
			const problem = `omp-subagent-ng: applying the delegation setting failed: ${errorText(error)}`;
			pi.logger.warn(problem);
			if (ctx.hasUI) ctx.ui.notify(problem, "error");
		});
	pi.on("session_start", (_event, ctx) => align(ctx));
	pi.on("session_switch", (_event, ctx) => align(ctx));
}
