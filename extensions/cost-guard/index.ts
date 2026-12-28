import { z } from "@oh-my-pi/omptype/zod";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { type CostedCall, sampleOf } from "../_shared/call-cost.ts";
import { createGrader } from "../_shared/call-grader.ts";
import { callerSession, evalToolSession } from "../_shared/caller-session.ts";
import { type DispatchAsk, extensionLogger } from "../_shared/dispatch-gates.ts";
import { errorText } from "../_shared/errors.ts";
import { sourceEffort } from "../_shared/fork-source.ts";
import { ORCHESTRATOR_AGENT, SWARM_TOOL } from "../_shared/orchestrator.ts";
import { type SessionCosts, sessionCosts } from "../_shared/session-costs.ts";
import { completionPrelude, preludeInstaller } from "./prelude.ts";

const itemSchema = z.object({
	from: z.string().nullable().optional(),
	agent: z.string().nullable().optional(),
	model: z.string().nullable().optional(),
	effort: z.enum(["lo", "med", "hi"]).nullable().optional(),
	task: z.string().nullable().optional(),
	steps: z.array(z.string()).nullable().optional(),
	solutionSpace: z.string().nullable().optional(),
});

const batchSchema = z.object({ context: z.string().nullable().optional(), tasks: z.array(z.unknown()) });

const completionSchema = z.object({
	prompt: z.string(),
	model: z.string().nullable().optional(),
	system: z.string().nullable().optional(),
	schema: z.record(z.string(), z.unknown()).nullable().optional(),
});

type Item = z.infer<typeof itemSchema>;

type SubagentTool = "task" | "fork_task" | typeof SWARM_TOOL;

const isSubagentTool = (name: string): name is SubagentTool => name === "task" || name === "fork_task" || name === SWARM_TOOL;

function itemOf(input: unknown): Item {
	const parsed = itemSchema.safeParse(input);
	return parsed.success ? parsed.data : { task: JSON.stringify(input) };
}

async function itemCall(costs: SessionCosts, tool: "task" | "fork_task", context: string, item: Item): Promise<CostedCall> {
	const named = item.agent?.trim() || undefined;
	const agent = named ?? (tool === "task" ? "task" : undefined);
	const text = item.steps?.join("\n") ?? item.task ?? "";
	return {
		label: `tool.${tool}(${agent === undefined ? "" : JSON.stringify(agent)})`,
		effort: await costs.subagentEffort({
			agent,
			model: item.model ?? undefined,
			effort: item.effort ?? undefined,
			inherits: tool === "fork_task" ? await sourceEffort(item.from ?? undefined, costs.session) : costs.session,
		}),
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
				effort: await costs.subagentEffort({
					agent: ORCHESTRATOR_AGENT,
					model: undefined,
					effort: undefined,
					inherits: costs.session,
				}),
				inputChars: brief.length,
				sample: sampleOf(brief),
			},
		];
	}
	const batch = batchSchema.safeParse(input);
	if (!batch.success) return [await itemCall(costs, tool, "", itemOf(input))];
	const { context, tasks } = batch.data;
	return Promise.all(tasks.map((item) => itemCall(costs, tool, context ?? "", itemOf(item))));
}

function completionCall(costs: SessionCosts, parameters: unknown): CostedCall | undefined {
	const parsed = completionSchema.safeParse(parameters);
	if (!parsed.success) return undefined;
	const { prompt, model, system, schema } = parsed.data;
	return {
		label: "completion()",
		effort: costs.completionEffort(model ?? undefined),
		inputChars: prompt.length + (system?.length ?? 0) + (schema ? JSON.stringify(schema).length : 0),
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
