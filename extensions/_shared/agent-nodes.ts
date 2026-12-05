import { z } from "@oh-my-pi/omptype/zod";
import { type JSX, type JSXNode, jsx } from "@oh-my-pi/pi-tui";
import { replaceTabs } from "@oh-my-pi/pi-tui/text/width";
import { sanitizeText } from "@oh-my-pi/pi-utils";
import { tr } from "../../omomp-shared/i18n.ts";

const ASSIGNMENT_PREFIX = /^\s*Complete assignment thoroughly:\s*/;

export const agentStatusSchema = z.enum(["pending", "running", "done", "failed", "aborted"]);

export const agentRowSchema = z.object({
	id: z.string(),
	agent: z.string().optional(),
	task: z.string().optional(),
	assignment: z.string().optional(),
	status: agentStatusSchema,
	model: z.string().optional(),
	thinking: z.string().optional(),
	tools: z.number().optional(),
	requests: z.number().optional(),
	tokens: z.number().optional(),
	cost: z.number().optional(),
	durationMs: z.number().optional(),
});

export type AgentRow = z.infer<typeof agentRowSchema>;
export type AgentStatus = AgentRow["status"];

const progressSchema = z.object({
	id: z.string(),
	agent: z.string(),
	status: z.enum(["pending", "running", "completed", "failed", "aborted"]),
	task: z.string(),
	description: z.string().optional(),
	assignment: z.string().optional(),
	toolCount: z.number(),
	requests: z.number(),
	tokens: z.number(),
	cost: z.number(),
	durationMs: z.number(),
	resolvedModel: z.string().optional(),
	resolvedModelIdentity: z.string().optional(),
	resolvedThinkingLevel: z.string().optional(),
});

const resultSchema = z.object({
	id: z.string(),
	agent: z.string(),
	task: z.string(),
	description: z.string().optional(),
	assignment: z.string().optional(),
	exitCode: z.number(),
	aborted: z.boolean().optional(),
	error: z.string().optional(),
	requests: z.number(),
	tokens: z.number(),
	durationMs: z.number(),
	resolvedModel: z.string().optional(),
	resolvedModelIdentity: z.string().optional(),
	resolvedThinkingLevel: z.string().optional(),
	usage: z.object({ cost: z.object({ total: z.number() }) }).optional(),
});

export const taskSnapshotSchema = z.object({
	results: z.array(resultSchema),
	progress: z.array(progressSchema).optional(),
	async: z.object({ state: z.string(), jobId: z.string() }).optional(),
});

export type TaskSnapshot = z.infer<typeof taskSnapshotSchema>;

type Progress = z.infer<typeof progressSchema>;
type Settled = z.infer<typeof resultSchema>;

export function clean(text: string): string {
	return replaceTabs(sanitizeText(text));
}

export function oneLine(text: string): string {
	return clean(text).replace(/\s+/g, " ").trim();
}

export function node<K extends keyof JSX.IntrinsicElements>(
	kind: K,
	attributes: JSX.IntrinsicElements[K] & Readonly<Record<string, unknown>>,
): JSXNode {
	return jsx(kind, attributes);
}

function summaryOf(source: { readonly description?: string; readonly assignment?: string; readonly task: string }): string {
	return oneLine(source.description || (source.assignment ?? source.task).replace(ASSIGNMENT_PREFIX, ""));
}

function progressStatus(status: Progress["status"]): AgentStatus {
	switch (status) {
		case "completed":
			return "done";
		case "pending":
		case "running":
		case "failed":
		case "aborted":
			return status;
		default: {
			const unreachable: never = status;
			return unreachable;
		}
	}
}

function settledStatus(result: Settled): AgentStatus {
	if (result.aborted === true) return "aborted";
	return result.exitCode === 0 ? "done" : "failed";
}

function progressRow(progress: Progress): AgentRow {
	return {
		id: progress.id,
		agent: progress.agent || undefined,
		task: summaryOf(progress) || undefined,
		assignment: progress.assignment ?? progress.task,
		status: progressStatus(progress.status),
		model: progress.resolvedModelIdentity ?? progress.resolvedModel,
		thinking: progress.resolvedThinkingLevel,
		tools: progress.toolCount,
		requests: progress.requests,
		tokens: progress.tokens,
		cost: progress.cost,
		durationMs: progress.durationMs,
	};
}

function settledRow(result: Settled): AgentRow {
	return {
		id: result.id,
		agent: result.agent || undefined,
		task: summaryOf(result) || undefined,
		assignment: result.assignment ?? result.task,
		status: settledStatus(result),
		model: result.resolvedModelIdentity ?? result.resolvedModel,
		thinking: result.resolvedThinkingLevel,
		requests: result.requests,
		tokens: result.tokens,
		cost: result.usage?.cost.total,
		durationMs: result.durationMs,
	};
}

export function rowsOf(snapshot: TaskSnapshot): AgentRow[] {
	const rows = snapshot.results.map(settledRow);
	const settled = new Set(snapshot.results.map((result) => result.id));
	for (const progress of snapshot.progress ?? []) if (!settled.has(progress.id)) rows.push(progressRow(progress));
	return rows;
}

function thinkingToken(level: string | undefined): string | undefined {
	switch (level) {
		case "minimal":
			return "thinkingMinimal";
		case "low":
			return "thinkingLow";
		case "medium":
			return "thinkingMedium";
		case "high":
			return "thinkingHigh";
		case "xhigh":
		case "max":
			return "thinkingXhigh";
		default:
			return undefined;
	}
}

const positive = (value: number | undefined): number | undefined => (value !== undefined && value > 0 ? value : undefined);

export interface AgentNodeOptions {
	readonly expanded: boolean;
	readonly background: boolean;
	readonly live: boolean;
}

function timing(row: AgentRow, live: boolean): { readonly age?: number; readonly took?: number } {
	if (row.status !== "running" && row.status !== "pending") return { took: row.durationMs };
	return live ? { age: row.durationMs } : {};
}

export function agentNode(row: AgentRow, options: AgentNodeOptions): JSXNode {
	const assignment = row.assignment === undefined ? "" : clean(row.assignment.replace(ASSIGNMENT_PREFIX, "")).trim();
	return node("agent", {
		key: row.id,
		name: oneLine(row.id),
		agent: row.agent === undefined ? undefined : oneLine(row.agent),
		task: row.task === undefined ? undefined : oneLine(row.task),
		status: row.status,
		model: row.model === undefined ? undefined : oneLine(row.model),
		thinking: thinkingToken(row.thinking),
		tool: null,
		stats: {
			tools: positive(row.tools),
			requests: positive(row.requests),
			tokens: positive(row.tokens),
			cost: positive(row.cost),
			...timing(row, options.live),
		},
		retry: null,
		badges: options.background ? [{ text: tr("background", "后台") }] : undefined,
		collapsible: assignment !== "",
		collapsed: !options.expanded,
		children: assignment === "" ? undefined : node("md", { key: "assignment", text: assignment }),
	});
}

export type Outcome = "success" | "error" | "running";

function outcomeGlyph(outcome: Outcome): JSXNode {
	switch (outcome) {
		case "success":
			return node("text", { key: "status", tone: "success", spans: [{ t: "✓", s: "success" }] });
		case "error":
			return node("text", { key: "status", tone: "error", spans: [{ t: "✗", s: "error" }] });
		case "running":
			return node("spinner", { key: "status", style: "dots" });
		default: {
			const unreachable: never = outcome;
			return unreachable;
		}
	}
}

export function headRow(label: string, summary: string, outcome: Outcome | undefined): JSXNode {
	return node("row", {
		key: "head",
		gap: "sm",
		children: [
			outcome === undefined ? undefined : outcomeGlyph(outcome),
			node("text", { key: "label", spans: [{ t: label, s: "accent strong" }] }),
			summary === "" ? undefined : node("text", { key: "args", truncate: "end", spans: [{ t: summary, s: "muted" }] }),
		],
	});
}

export function column(key: string, children: readonly JSXNode[]): JSXNode {
	return node("col", { key, children: [...children] });
}
