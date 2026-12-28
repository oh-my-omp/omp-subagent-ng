import { z } from "@oh-my-pi/omptype/zod";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { type CostedCall, sampleOf } from "../_shared/call-cost.ts";
import { createGrader } from "../_shared/call-grader.ts";
import { callerSession, evalToolSession } from "../_shared/caller-session.ts";
import { type DispatchAsk, extensionLogger } from "../_shared/dispatch-gates.ts";
import { errorText } from "../_shared/errors.ts";
import { ORCHESTRATOR_AGENT, SWARM_TOOL } from "../_shared/orchestrator.ts";
import { type SessionCosts, sessionCosts } from "../_shared/session-costs.ts";
import { completionPrelude, preludeInstaller } from "./prelude.ts";

const itemSchema = z.object({
	agent: z.string().optional(),
	model: z.string().optional(),
	effort: z.enum(["lo", "med", "hi"]).optional(),
	task: z.string().optional(),
	steps: z.array(z.string()).optional(),
	solutionSpace: z.string().optional(),
});

const batchSchema = z.object({ context: z.string().optional(), tasks: z.array(itemSchema) });

const completionSchema = z.object({
	prompt: z.string(),
	model: z.string().optional(),
	system: z.string().optional(),
	schema: z.record(z.string(), z.unknown()).optional(),
});

type Item = z.infer<typeof itemSchema>;

type SubagentTool = "task" | "fork_task" | typeof SWARM_TOOL;

const isSubagentTool = (name: string): name is SubagentTool => name === "task" || name === "fork_task" || name === SWARM_TOOL;

async function itemCall(costs: SessionCosts, tool: "task" | "fork_task", context: string, item: Item): Promise<CostedCall> {
	const named = item.agent?.trim() || undefined;
	const agent = named ?? (tool === "task" ? "task" : undefined);
	const text = item.steps?.join("\n") ?? item.task ?? "";
	return {
		label: `tool.${tool}(${agent === undefined ? "" : JSON.stringify(agent)})`,
		effort: await costs.subagentEffort({ agent, model: item.model, effort: item.effort }),
		inputChars: context.length + text.length + (item.solutionSpace?.length ?? 0),
		sample: sampleOf(text),
	};
}

async function subagentCalls(costs: SessionCosts, tool: SubagentTool, input: unknown): Promise<readonly CostedCall[]> {
	if (tool === SWARM_TOOL) {
		const brief = JSON.stringify(input) ?? "";
		return [
			{
				label: `tool.${tool}()`,
				effort: await costs.subagentEffort({ agent: ORCHESTRATOR_AGENT, model: undefined, effort: undefined }),
				inputChars: brief.length,
				sample: sampleOf(brief),
			},
		];
	}
	const batch = batchSchema.safeParse(input);
	if (batch.success) {
		const { context = "", tasks } = batch.data;
		return Promise.all(tasks.map((item) => itemCall(costs, tool, context, item)));
	}
	const flat = itemSchema.safeParse(input);
	return [await itemCall(costs, tool, "", flat.success ? flat.data : { task: JSON.stringify(input) })];
}

function completionCall(costs: SessionCosts, parameters: unknown): CostedCall | undefined {
	const parsed = completionSchema.safeParse(parameters);
	if (!parsed.success) return undefined;
	const { prompt, model, system, schema } = parsed.data;
	return {
		label: "completion()",
		effort: costs.completionEffort(model),
		inputChars: prompt.length + (system?.length ?? 0) + (schema === undefined ? 0 : JSON.stringify(schema).length),
		sample: sampleOf(prompt),
	};
}

export function installCostGuard(pi: ExtensionAPI, ask?: DispatchAsk): void {
	const grader = createGrader(extensionLogger(pi), ask);
	const cells = new Map<string, SessionCosts>();
	const install = preludeInstaller(
		completionPrelude(async (parameters, cell) => {
			const costs = cell === undefined ? undefined : cells.get(cell);
			const call = costs && completionCall(costs, parameters);
			return costs && call ? costs.admit([call]) : undefined;
		}),
	);

	const openCell = (cell: string, ctx: ExtensionContext): void => {
		const session = callerSession(ctx);
		const tools = session && evalToolSession(session);
		if (!session || !tools) return;
		install(tools);
		cells.set(cell, sessionCosts(session, ctx, "eval", grader));
	};

	pi.on("tool_call", async (event, ctx) => {
		if (event.toolName === "eval") {
			openCell(event.toolCallId, ctx);
			return undefined;
		}
		const costs = event.parentToolCallId === undefined ? undefined : cells.get(event.parentToolCallId);
		if (costs === undefined || !isSubagentTool(event.toolName)) return undefined;
		try {
			const reason = await costs.admit(await subagentCalls(costs, event.toolName, event.input));
			return reason === undefined ? undefined : { block: true, reason };
		} catch (error) {
			return { block: true, reason: `This call was not run: checking its cost failed: ${errorText(error)}` };
		}
	});
}

export default function costGuard(pi: ExtensionAPI): void {
	installCostGuard(pi);
}
