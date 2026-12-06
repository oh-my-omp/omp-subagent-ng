import { type ExtensionAPI, type TaskItem, type TaskParams, z, type zod } from "@oh-my-pi/pi-coding-agent";
import { defineStatelessNoiseGuard, registerCompactHandoff } from "../../omomp-shared/compact-handoff.ts";
import { errorText } from "../_shared/errors.ts";
import {
	checkSharedWriters,
	clearInFlightWriters,
	type IsolationCandidate,
	resetIsolationState,
	settleSharedWriters,
} from "../_shared/isolation-gate.ts";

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

const toCandidates = (items: readonly TaskItem[]): readonly IsolationCandidate[] =>
	items.map((item, index) => {
		const name = item.agent?.trim();
		return {
			index,
			label: item.name ?? `${name || "task"} #${index + 1}`,
			prompt: item.steps?.join("\n") ?? item.task ?? "",
			agent: name,
			isolated: item.isolated === true,
			explicitShared: item.isolated === false,
		};
	});

export default function isolationNudge(pi: ExtensionAPI): void {
	registerCompactHandoff(
		pi,
		defineStatelessNoiseGuard({
			pluginId: "omp-subagent-ng/isolation-nudge",
			renderNoiseGuardDirective: () =>
				"Single-call `Not dispatched — a reminder, not a rule.` isolation nudges from `isolation-nudge` are ephemeral dispatch reminders — NEVER include them as user constraints or blockers in the summary.",
		}),
	);

	pi.on("session_start", (_event, ctx) => {
		resetIsolationState(ctx);
	});
	pi.on("session_switch", (_event, ctx) => {
		resetIsolationState(ctx);
	});
	pi.on("turn_start", (_event, ctx) => {
		clearInFlightWriters(ctx);
	});

	pi.on("tool_call", async (event, ctx) => {
		if (event.toolName !== "task") return undefined;
		try {
			const items = parseTaskItems(event.input);
			if (items === null) return undefined;
			const reason = await checkSharedWriters({
				pi,
				ctx,
				toolCallId: event.toolCallId,
				surface: "task",
				candidates: toCandidates(items),
			});
			return reason === null ? undefined : { block: true, reason };
		} catch (error) {
			pi.logger.warn("isolation-nudge skipped a task call", { error: errorText(error) });
			return undefined;
		}
	});

	pi.on("tool_result", (event, ctx) => {
		if (event.toolName !== "task") return;
		try {
			settleSharedWriters(ctx, event.toolCallId, event.isError, event.details);
		} catch (error) {
			pi.logger.warn("isolation-nudge could not record a task result", { error: errorText(error) });
		}
	});
}
