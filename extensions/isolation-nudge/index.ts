import { type ExtensionAPI, type TaskItem, type TaskParams, z, type zod } from "@oh-my-pi/pi-coding-agent";
import { gated } from "../_shared/activation.ts";
import { errorText } from "../_shared/errors.ts";
import { type IsolationCandidate, refuseSharedWriters } from "../_shared/isolation-gate.ts";
import { FORK_AGENT, ORCHESTRATOR_AGENT } from "../_shared/orchestrator.ts";

const taskItemShape = {
	task: z
		.string()
		.refine((task) => task.trim() !== "")
		.optional(),
	steps: z
		.array(z.string())
		.min(1)
		.refine((steps) => steps.every((step) => step.trim() !== ""))
		.optional(),
	name: z.string().optional(),
	agent: z.string().optional(),
	isolated: z.boolean().optional(),
} satisfies { [K in keyof TaskItem]?: zod.ZodLikeSchema<TaskItem[K]> };

const taskItemSchema: zod.ZodLikeSchema<TaskItem> = z
	.object(taskItemShape)
	.refine((item) => (item.task === undefined) !== (item.steps === undefined));

const batchShape = { tasks: z.array(taskItemSchema) } satisfies { [K in keyof TaskParams]?: zod.ZodLikeSchema<TaskParams[K]> };
const batchSchema: zod.ZodLikeSchema<Required<Pick<TaskParams, "tasks">>> = z.object(batchShape);

const parseTaskItems = (input: unknown): readonly TaskItem[] | null => {
	const batch = batchSchema.safeParse(input);
	if (batch.success) return batch.data.tasks;
	const flat = taskItemSchema.safeParse(input);
	return flat.success ? [flat.data] : null;
};

const GATED_ELSEWHERE: ReadonlySet<string> = new Set([ORCHESTRATOR_AGENT, FORK_AGENT]);

const toCandidates = (items: readonly TaskItem[]): readonly IsolationCandidate[] =>
	items.flatMap((item, index) => {
		const agent = item.agent?.trim();
		if (agent !== undefined && GATED_ELSEWHERE.has(agent)) return [];
		return [{ label: item.name ?? `${agent || "task"} #${index + 1}`, agent, isolated: item.isolated === true }];
	});

export default gated((pi, scope) => {
	if (scope === "swarm") installIsolationNudge(pi);
});

export function installIsolationNudge(pi: ExtensionAPI): void {
	pi.on("tool_call", async (event, ctx) => {
		if (event.toolName !== "task") return undefined;
		try {
			const items = parseTaskItems(event.input);
			if (items === null) return undefined;
			const cwd = ctx.cwd ?? ctx.sessionManager.getCwd();
			const reason = await refuseSharedWriters({ pi, ctx, cwd, surface: "task", candidates: toCandidates(items) });
			return reason === null ? undefined : { block: true, reason };
		} catch (error) {
			pi.logger.warn("isolation-nudge skipped a task call", { error: errorText(error) });
			return undefined;
		}
	});
}
