import type { EphemeralTurnOptions, EphemeralTurnResult } from "@oh-my-pi/pi-coding-agent";
import { errorText } from "../_shared/errors.ts";
import type { DispatchWindowLedger } from "./ledger.ts";
import { type CommitReport, type KbPatch, kbPatchSchema, type ModelStore, type TipsStore } from "./schema.ts";
import {
	commitKbPatch,
	readGlobalTipsStore,
	readModelStore,
	readProjectTipsStore,
	resolveKbRoot,
	resolveProjectRoot,
	type StoreLocation,
} from "./store.ts";

export const PRE_COMPACT_TIMEOUT_MS = 15_000;
export const IDLE_HARVEST_TIMEOUT_MS = 30_000;
export const YIELD_HARVEST_TIMEOUT_MS = 15_000;
export const MILESTONE_SETTLED_THRESHOLD = 3;
export const MIN_IDLE_HARVEST_COOLDOWN_MS = 180_000;

export type EphemeralTurnRunner = (options: EphemeralTurnOptions) => Promise<Pick<EphemeralTurnResult, "replyText">>;

export type ParsedHarvestReply =
	| { readonly kind: "noop" }
	| { readonly kind: "patch"; readonly patch: KbPatch }
	| { readonly kind: "invalid"; readonly reason: string };

export type HarvestOutcome =
	| { readonly kind: "committed"; readonly report: CommitReport }
	| { readonly kind: "noop" }
	| { readonly kind: "skipped"; readonly reason: string }
	| { readonly kind: "failed"; readonly reason: string };

function isPatchEmpty(patch: KbPatch): boolean {
	return (
		(patch.modelOps?.length ?? 0) === 0 &&
		(patch.routingOps?.length ?? 0) === 0 &&
		(patch.principleOps?.length ?? 0) === 0 &&
		(patch.tipOps?.length ?? 0) === 0
	);
}

function extractJsonText(raw: string): string | undefined {
	const trimmed = raw.trim();
	if (trimmed === "" || /^NOOP\b/i.test(trimmed)) return undefined;
	const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
	if (fenced?.[1]) return fenced[1].trim();
	const start = trimmed.indexOf("{");
	const end = trimmed.lastIndexOf("}");
	if (start >= 0 && end > start) return trimmed.slice(start, end + 1);
	return undefined;
}

export function parseHarvestReply(rawText: string): ParsedHarvestReply {
	const trimmed = rawText.trim();
	if (trimmed === "" || /^NOOP\b/i.test(trimmed)) return { kind: "noop" };
	const jsonText = extractJsonText(trimmed);
	if (jsonText === undefined) return { kind: "invalid", reason: `no JSON object found in reply: ${trimmed.slice(0, 120)}` };
	let decoded: unknown;
	try {
		decoded = JSON.parse(jsonText);
	} catch (error) {
		return { kind: "invalid", reason: `invalid JSON: ${errorText(error)}` };
	}
	const parsed = kbPatchSchema.safeParse(decoded);
	if (!parsed.success) {
		return { kind: "invalid", reason: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") };
	}
	return isPatchEmpty(parsed.data) ? { kind: "noop" } : { kind: "patch", patch: parsed.data };
}

function existingSnapshotForPrompt(
	ledger: DispatchWindowLedger,
	modelStore: ModelStore,
	globalTips: TipsStore,
	projectTips: TipsStore,
): Record<string, unknown> {
	const involvedModels = new Set<string>();
	for (const child of ledger.settledChildren) {
		for (const model of child.actualModels) involvedModels.add(model);
	}
	const models: Record<string, readonly { id: string; text: string }[]> = {};
	for (const modelId of involvedModels) {
		const profile = modelStore.models[modelId];
		if (profile !== undefined) {
			models[modelId] = profile.entries.map((entry) => ({ id: entry.id, text: entry.text }));
		}
	}
	const mapTopics = (store: TipsStore): Record<string, readonly { id: string; text: string }[]> => {
		const out: Record<string, readonly { id: string; text: string }[]> = {};
		for (const [topic, entries] of Object.entries(store.topics)) {
			out[topic] = entries.map((entry) => ({ id: entry.id, text: entry.text }));
		}
		return out;
	};
	return {
		routing: modelStore.routing.map((r) => ({ id: r.id, task: r.task, preferred: r.preferred, fallback: r.fallback })),
		principles: modelStore.principles.map((p) => ({ id: p.id, text: p.text })),
		models,
		globalTips: mapTopics(globalTips),
		projectTips: mapTopics(projectTips),
	};
}

export function buildHarvestPrompt(
	ledger: DispatchWindowLedger,
	modelStore: ModelStore,
	globalTips: TipsStore,
	projectTips: TipsStore,
): string {
	const existing = existingSnapshotForPrompt(ledger, modelStore, globalTips, projectTips);
	return [
		"Side-channel orchestrator knowledge harvest (read-only; do NOT call any tools, do NOT alter your plan, reply ONLY with valid JSON or `{}`).",
		"Review your recent orchestration experience since the last harvest and decide whether there are durable, reusable lessons worth recording in the built-in model impressions store or dual-layer orchestration tips store.",
		"Strict rules:",
		"- Return `{}` when nothing durable or generalizable was observed (do NOT record one-off minor glitches, issue/PR numbers, dates, temporary paths, or agent instance IDs).",
		"- For `modelOps`, you MUST key every entry by the ACTUAL executed model ID from `<objective-dispatch-ledger>` (NEVER by tier/role names like `task:low`, especially when `fallback: true`). Each model impression must be concise (<= 30 Chinese chars), stating consistent strengths, failure modes, or how to steer it.",
		'- For `tipOps`, set `scope: "global"` ONLY for cross-project orchestration methodology or `omp-subagent-ng` tool invariants; set `scope: "project"` for ANYTHING specific to this repository, test hosts/clusters, preview environments, reference baselines, or repo-specific paths/workflows.',
		"- When a new observation refines or contradicts an existing entry shown in `<existing-kb-snapshot>`, use `replace` or `merge` referencing its `id` instead of adding duplicates or contradictions.",
		"Output JSON schema (all top-level arrays optional):",
		'```json\n{\n  "modelOps": [{ "op": "add", "modelId": "<actual-id>", "text": "<=30字>" }, { "op": "replace", "modelId": "<actual-id>", "targetId": "m1", "text": "..." }, { "op": "merge", "modelId": "<actual-id>", "targetIds": ["m1","m2"], "text": "..." }, { "op": "drop", "modelId": "<actual-id>", "targetIds": ["m1"] }],\n  "routingOps": [{ "op": "add", "task": "...", "preferred": "...", "fallback": "..." }, { "op": "replace", "targetId": "r1", "task": "...", "preferred": "...", "fallback": "..." }, { "op": "drop", "targetIds": ["r1"] }],\n  "principleOps": [{ "op": "add", "text": "..." }, { "op": "replace", "targetId": "p1", "text": "..." }, { "op": "drop", "targetIds": ["p1"] }],\n  "tipOps": [{ "op": "add", "scope": "global|project", "topic": "<场景>", "text": "..." }, { "op": "replace", "scope": "global|project", "topic": "<场景>", "targetId": "g1", "text": "..." }, { "op": "merge", "scope": "global|project", "topic": "<场景>", "targetIds": ["g1","g2"], "text": "..." }, { "op": "drop", "scope": "global|project", "topic": "<场景>", "targetIds": ["g1"] }]\n}\n```',
		`<objective-dispatch-ledger>\n${JSON.stringify(ledger, null, 2)}\n</objective-dispatch-ledger>`,
		`<existing-kb-snapshot>\n${JSON.stringify(existing, null, 2)}\n</existing-kb-snapshot>`,
	].join("\n\n");
}

export interface RunHarvestOptions {
	readonly ledger: DispatchWindowLedger;
	readonly runSideTurn: EphemeralTurnRunner;
	readonly location?: StoreLocation;
	readonly timeoutMs: number;
	readonly signal?: AbortSignal;
	readonly now?: number;
}

export async function runHarvest(options: RunHarvestOptions): Promise<HarvestOutcome> {
	if (!options.ledger.hasActivity) return { kind: "skipped", reason: "no unharvested dispatch activity" };
	const kbRoot = resolveKbRoot(options.location);
	const projectRoot = options.location?.projectRoot ?? (options.location?.cwd ? resolveProjectRoot(options.location.cwd) : undefined);
	const modelStore = readModelStore(kbRoot);
	const globalTips = readGlobalTipsStore(kbRoot);
	const projectTips =
		projectRoot === undefined ? { schema: 1 as const, updatedAt: 0, topics: {} } : readProjectTipsStore(projectRoot, kbRoot);
	const promptText = buildHarvestPrompt(options.ledger, modelStore, globalTips, projectTips);

	const timeout = AbortSignal.timeout(options.timeoutMs);
	const combined = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
	if (combined.aborted) return { kind: "skipped", reason: "aborted" };

	let replyText: string;
	try {
		const reply = await options.runSideTurn({
			promptText,
			minimizeEffort: true,
			purpose: "orchestrator-kb-harvest",
			signal: combined,
		});
		replyText = reply.replyText;
	} catch (error) {
		if (combined.aborted) return { kind: "skipped", reason: "aborted or timed out" };
		return { kind: "failed", reason: errorText(error) };
	}

	if (combined.aborted) return { kind: "skipped", reason: "aborted after reply" };
	const parsed = parseHarvestReply(replyText);
	switch (parsed.kind) {
		case "noop":
			return { kind: "noop" };
		case "invalid":
			return { kind: "failed", reason: parsed.reason };
		case "patch": {
			const report = commitKbPatch(parsed.patch, options.location, options.now ?? Date.now());
			const totalApplied =
				report.appliedModels + report.appliedRouting + report.appliedPrinciples + report.appliedGlobalTips + report.appliedProjectTips;
			return totalApplied > 0 ? { kind: "committed", report } : { kind: "noop" };
		}
		default: {
			const unreachable: never = parsed;
			return unreachable;
		}
	}
}
