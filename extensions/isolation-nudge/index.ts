import {
	type ExtensionAPI,
	type ExtensionContext,
	type TaskItem,
	type TaskParams,
	type ToolCallEventResult,
	z,
	type zod,
} from "@oh-my-pi/pi-coding-agent";
import { defineStatelessNoiseGuard, registerCompactHandoff } from "../../omomp-shared/compact-handoff.ts";
import { errorText } from "../_shared/errors.ts";
import {
	checkSharedWriters,
	clearInFlightWriters,
	type IsolationCandidate,
	resetIsolationState,
	settleSharedWriters,
} from "../_shared/isolation-gate.ts";
import { claim, describeConflict, editTargets, findConflict, leasesFor, release } from "../_shared/leases.ts";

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

const cwdOf = (ctx: ExtensionContext): string => ctx.cwd ?? ctx.sessionManager.getCwd();

async function leaseCheck(toolName: string, input: unknown, ctx: ExtensionContext): Promise<ToolCallEventResult | undefined> {
	const cwd = cwdOf(ctx);
	const targets = editTargets(toolName, input, cwd);
	if (targets === undefined || targets.length === 0) return undefined;
	const leases = leasesFor(cwd);
	if (leases === undefined) return undefined;
	if (ctx.agent.kind === "main") {
		const conflict = await findConflict(leases, ctx.agent.id, targets);
		if (conflict === undefined) return undefined;
		return {
			block: true,
			reason: `${describeConflict(conflict)} The main agent does not edit what a running swarm or worker has leased: wait for its result, send it a typed \`swarm_message\`, or stop it first.`,
		};
	}
	const conflict = await claim(leases, ctx.agent.id, targets, "run");
	if (conflict === undefined) return undefined;
	return {
		block: true,
		reason: `${describeConflict(conflict)} Another agent is editing it in this shared checkout; tell your parent what needs to change there instead of racing it.`,
	};
}

async function releaseLeases(ctx: ExtensionContext): Promise<void> {
	if (ctx.agent.kind === "main") return;
	const leases = leasesFor(cwdOf(ctx));
	if (leases !== undefined) await release(leases, ctx.agent.id);
}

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
		if (event.toolName !== "task") {
			try {
				return await leaseCheck(event.toolName, event.input, ctx);
			} catch (error) {
				pi.logger.warn("isolation-nudge skipped a path lease check", { tool: event.toolName, error: errorText(error) });
				return undefined;
			}
		}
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

	pi.on("session_shutdown", async (_event, ctx) => {
		await releaseLeases(ctx).catch((error: unknown) =>
			pi.logger.warn("isolation-nudge could not release path leases", { error: errorText(error) }),
		);
	});

	pi.on("tool_result", async (event, ctx) => {
		if (event.toolName === "yield" && !event.isError) {
			await releaseLeases(ctx).catch((error: unknown) =>
				pi.logger.warn("isolation-nudge could not release path leases", { error: errorText(error) }),
			);
			return;
		}
		if (event.toolName !== "task") return;
		try {
			settleSharedWriters(ctx, event.toolCallId, event.isError, event.details);
		} catch (error) {
			pi.logger.warn("isolation-nudge could not record a task result", { error: errorText(error) });
		}
	});
}
