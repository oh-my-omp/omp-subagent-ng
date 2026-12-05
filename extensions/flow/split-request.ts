import { z } from "@oh-my-pi/omptype/zod";
import type { CustomMessage, ExtensionUIContext } from "@oh-my-pi/pi-coding-agent";
import type { JSXNode } from "@oh-my-pi/pi-tui";
import { tr } from "../../omomp-shared/i18n.ts";
import { clean, node, oneLine } from "../_shared/agent-nodes.ts";

export const SPLIT_REQUEST = "flow-split";

export const splitRequestSchema = z.object({
	flow: z.string(),
	key: z.string(),
	session: z.string(),
	details: z.string(),
	parts: z.array(z.string()),
});

export type SplitRequest = z.infer<typeof splitRequestSchema>;

export type Verdict = { readonly kind: "agree" } | { readonly kind: "disagree"; readonly reason: string };

export type SplitUi = Pick<ExtensionUIContext, "input" | "notify">;

export type SplitDecider = {
	readonly decide: (request: SplitRequest, verdict: Verdict) => boolean;
	readonly ui: () => SplitUi | undefined;
	readonly warn: (error: unknown) => void;
};

function settle(decider: SplitDecider, request: SplitRequest, verdict: Verdict, ui: SplitUi | undefined): void {
	if (decider.decide(request, verdict)) return;
	ui?.notify(
		tr(`The split request of ${request.key} is no longer waiting for an answer`, `${request.key} 的拆分请求已没有待答复`),
		"warning",
	);
}

export async function answerSplit(decider: SplitDecider, request: SplitRequest, act: string): Promise<void> {
	const ui = decider.ui();
	switch (act) {
		case "agree":
			settle(decider, request, { kind: "agree" }, ui);
			return;
		case "disagree": {
			if (!ui) return;
			const reason = (
				await ui.input(
					tr(`Why refuse splitting ${request.key}?`, `为什么拒绝拆分 ${request.key}？`),
					tr("The session continues with your reason", "会话会带着这条理由继续"),
				)
			)?.trim();
			if (!reason) return;
			settle(decider, request, { kind: "disagree", reason }, ui);
			return;
		}
		default:
			return;
	}
}

export function renderSplitRequest(message: Pick<CustomMessage<unknown>, "details">, decider: SplitDecider): JSXNode | undefined {
	const parsed = splitRequestSchema.safeParse(message.details);
	if (!parsed.success) return undefined;
	const request = parsed.data;
	const details = clean(request.details).trim();
	return node("section", {
		key: "split",
		head: [
			{ t: tr("Split request", "拆分请求"), s: "accent strong" },
			{ t: ` · ${oneLine(request.key)}`, s: "muted" },
		],
		children: [
			node("kv", {
				key: "where",
				items: [
					{ k: tr("Item", "条目"), v: oneLine(request.key) },
					{ k: tr("Session", "会话"), v: oneLine(request.session) },
					{ k: tr("Parts", "份数"), v: String(request.parts.length) },
				],
			}),
			details === "" ? undefined : node("text", { key: "details", wrap: "word", text: details }),
			node("list", {
				key: "parts",
				children: request.parts.map((part, index) =>
					node("item", { key: `part-${index}`, label: oneLine(part), detail: String(index + 1) }),
				),
			}),
			node("buttons", {
				key: "answer",
				label: tr("Answer the split request", "答复拆分请求"),
				onAction: (act) => answerSplit(decider, request, act).catch(decider.warn),
				children: [
					node("button", { key: "agree", text: tr("Agree", "同意"), variant: "primary", actions: { click: "agree" } }),
					node("button", { key: "disagree", text: tr("Disagree", "拒绝"), actions: { click: "disagree" } }),
				],
			}),
		],
	});
}
