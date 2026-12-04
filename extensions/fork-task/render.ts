import { z } from "@oh-my-pi/omptype/zod";
import type { AgentToolResult, ToolRenderResultOptions } from "@oh-my-pi/pi-coding-agent";
import { type JSXNode, nativeRendering } from "@oh-my-pi/pi-tui";
import { tr } from "../../omomp-shared/i18n.ts";
import { agentNode, column, headRow, node, oneLine, rowsOf, taskSnapshotSchema } from "../_shared/agent-nodes.ts";

const argsSchema = z.object({
	context: z.string().optional(),
	tasks: z.array(z.object({ name: z.string().optional() })).optional(),
});

export const failureSchema = z.object({ failure: z.string() });

export type ForkTaskFailure = z.infer<typeof failureSchema>;

export function forkTaskLabel(): string {
	return tr("Fork Task", "分叉任务");
}

function argsSummary(args: unknown): string {
	const parsed = argsSchema.safeParse(args);
	if (!parsed.success) return "";
	const tasks = parsed.data.tasks ?? [];
	const names = tasks.flatMap((task) => (task.name ? [oneLine(task.name)] : []));
	const who =
		names.length === tasks.length && names.length > 0
			? names.join(", ")
			: tasks.length > 0
				? tr(`${tasks.length} tasks`, `${tasks.length} 个任务`)
				: "";
	const context = parsed.data.context === undefined ? "" : oneLine(parsed.data.context);
	return [who, context].filter((part) => part !== "").join(" · ");
}

export function renderForkTaskCall(args: unknown): JSXNode | undefined {
	if (nativeRendering()) return undefined;
	return headRow(forkTaskLabel(), argsSummary(args), undefined);
}

export function renderForkTaskResult(result: AgentToolResult<unknown>, options: ToolRenderResultOptions): JSXNode | undefined {
	const snapshot = taskSnapshotSchema.safeParse(result.details);
	if (snapshot.success) {
		const rows = rowsOf(snapshot.data);
		if (rows.length > 0) {
			const background = snapshot.data.async !== undefined;
			return column(
				"agents",
				rows.map((row) => agentNode(row, { expanded: options.expanded, background })),
			);
		}
	}
	const failure = failureSchema.safeParse(result.details);
	if (!failure.success) return undefined;
	return node("text", {
		key: "failure",
		tone: "error",
		wrap: "word",
		spans: [
			{ t: tr("Not forked: ", "未分叉："), s: "error strong" },
			{ t: oneLine(failure.data.failure), s: "error" },
		],
	});
}
