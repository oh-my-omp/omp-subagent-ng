import { z } from "@oh-my-pi/omptype/zod";
import type { AgentToolResult, ToolRenderResultOptions } from "@oh-my-pi/pi-coding-agent";
import { type JSXNode, nativeRendering } from "@oh-my-pi/pi-tui";
import { tr } from "../../omomp-shared/i18n.ts";
import { type AgentRow, agentNode, agentRowSchema, column, headRow, node, oneLine } from "../_shared/agent-nodes.ts";

const modeSchema = z.enum(["idle", "running", "stopped"]);

export const flowDetailsSchema = z.union([
	z.object({ accepted: z.literal(true), mode: modeSchema.optional(), agents: z.array(agentRowSchema).optional() }),
	z.object({ accepted: z.literal(false), refusals: z.array(z.string()).optional() }),
]);

export type FlowDetails = z.infer<typeof flowDetailsSchema>;

const argsSchema = z.object({
	op: z.string().optional(),
	keys: z.array(z.string()).optional(),
	name: z.string().optional(),
	reason: z.string().optional(),
});

export function flowLabel(): string {
	return tr("Flow", "流程");
}

function argsSummary(args: unknown): string {
	const parsed = argsSchema.safeParse(args);
	if (!parsed.success) return "";
	const { op, keys, name, reason } = parsed.data;
	return [op, ...(keys ?? []), name, reason]
		.flatMap((part) => (part === undefined ? [] : [oneLine(part)]))
		.filter((part) => part !== "")
		.join(" ");
}

export function renderFlowCall(args: unknown): JSXNode | undefined {
	if (nativeRendering()) return undefined;
	return headRow(flowLabel(), argsSummary(args), undefined);
}

function agentsBody(agents: readonly AgentRow[], options: ToolRenderResultOptions): JSXNode {
	if (agents.length === 0) {
		return node("text", { key: "empty", spans: [{ t: tr("No sessions yet", "还没有会话"), s: "muted" }] });
	}
	return column(
		"agents",
		agents.map((row) => agentNode(row, { expanded: options.expanded, background: false, live: options.isPartial })),
	);
}

function refusalsBody(refusals: readonly string[]): JSXNode {
	return column("refusals", [
		node("text", { key: "head", tone: "error", spans: [{ t: tr("Refused", "已拒绝"), s: "error strong" }] }),
		...refusals.map((refusal, index) =>
			node("text", { key: `refusal-${index}`, wrap: "word", spans: [{ t: oneLine(refusal), s: "error" }] }),
		),
	]);
}

export function renderFlowResult(result: AgentToolResult<unknown>, options: ToolRenderResultOptions): JSXNode | undefined {
	const parsed = flowDetailsSchema.safeParse(result.details);
	if (!parsed.success) return undefined;
	const details = parsed.data;
	return details.accepted ? agentsBody(details.agents ?? [], options) : refusalsBody(details.refusals ?? []);
}
