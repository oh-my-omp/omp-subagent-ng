import { THINKING_EFFORTS } from "@oh-my-pi/pi-catalog";
import type { AgentSession, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { type AgentRef, AgentRegistry, type AgentRegistryApi } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { isAgentViewSession } from "@oh-my-pi/pi-coding-agent/session/agent-session-handle";
import { callerSession } from "../_shared/caller-session.ts";
import { DISPATCH_JUDGE_ROLES } from "../_shared/dispatch-gates.ts";
import { errorText } from "../_shared/errors.ts";
import { requestRefusal, sideTurnEffort } from "../_shared/model-admission.ts";
import { isOrchestratorRef } from "../_shared/orchestrator.ts";
import { completeRoleChain } from "../_shared/role-chain.ts";
import { type Brief, briefSummary } from "./brief.ts";
import { stopOrchestrator } from "./stop.ts";

export const PROBE_TIMEOUT_MS = 25_000;
const BOOT_GRACE_MS = 12_000;

const LOW_EFFORT = THINKING_EFFORTS.find((effort) => effort === "low");

export type ConflictProbeVerdict =
	| { readonly kind: "unrelated"; readonly id: string; readonly currentWork: string }
	| { readonly kind: "related"; readonly id: string; readonly currentWork: string; readonly reason: string }
	| { readonly kind: "probe_busy_or_uncertain"; readonly id: string; readonly reason: string };

type Related = Extract<ConflictProbeVerdict, { kind: "related" }>;
type Uncertain = Extract<ConflictProbeVerdict, { kind: "probe_busy_or_uncertain" }>;
type Stopped = { readonly id: string; readonly reason: string };

export type ConflictDecision =
	| { readonly kind: "allow"; readonly killed: readonly Stopped[] }
	| {
			readonly kind: "conflict";
			readonly related: readonly Related[];
			readonly uncertain: readonly Uncertain[];
			readonly killed: readonly Stopped[];
	  };

export type RunningOrchestrator = {
	readonly ref: AgentRef;
	readonly priorBrief: Brief | undefined;
};

export type ConflictProbeDeps = {
	readonly registry?: AgentRegistryApi;
	readonly probeSession?: (ref: AgentRef, promptText: string, signal: AbortSignal) => Promise<string>;
	readonly judgeBootingBrief?: (
		ctx: ExtensionContext,
		priorBrief: Brief,
		candidate: Brief,
		signal: AbortSignal,
	) => Promise<string | undefined>;
	readonly timeoutMs?: number;
	readonly now?: () => number;
};

const BOOT_JUDGE_SYSTEM = [
	"You check whether a newly requested swarm orchestrator conflicts or overlaps with an existing orchestrator that just started.",
	"Answer RELATED if they touch overlapping files/checkouts/subsystems/PRs/issues, duplicate work, or share mutable runtime state.",
	"Answer UNRELATED if their surfaces and deliverables are disjoint, or if the new request is an explicitly independent read-only review/audit (`Changes: none`) that requires a separate context.",
	"Reply in exactly 3 lines:",
	"VERDICT: RELATED | UNRELATED",
	"CURRENT_WORK: <one concise sentence summarizing the existing orchestrator's scope>",
	"REASON: <one concise sentence explaining why they overlap/conflict or why they are independent>",
].join("\n");

export function findRunningOrchestrators(
	parentId: string,
	parent: Pick<AgentSession, "asyncJobManager">,
	priorBriefs: ReadonlyMap<string, Brief> | undefined,
	registry: AgentRegistryApi = AgentRegistry.global(),
): readonly RunningOrchestrator[] {
	const results: RunningOrchestrator[] = [];
	for (const ref of registry.list()) {
		if (!isOrchestratorRef(ref)) continue;
		if (ref.parentId !== parentId) continue;
		if (ref.status !== "running") continue;
		const job = parent.asyncJobManager?.getJob(ref.id);
		if (job !== undefined && job.status !== "running") continue;
		results.push({ ref, priorBrief: priorBriefs?.get(ref.id) });
	}
	return results;
}

export function buildConflictProbePrompt(candidate: Brief, priorBrief?: Brief): string {
	const sections = [
		"Side-channel conflict check (read-only; do NOT call tools or change your plan).",
		"The main agent wants to launch ANOTHER swarm orchestrator in parallel with you for the incoming request below.",
		"Decide whether the incoming request is UNRELATED to your current work (safe for a separate orchestrator to handle independently) or RELATED (overlaps/conflicts with your active scope, files, worktrees, PRs/issues, mutable runtime state, or duplicates your work, so the main agent should reconsider).",
		"Guidelines:",
		"- Answer RELATED if both touch the same files/checkout/subsystem/PR/issue, would edit overlapping surfaces, depend on each other's in-flight output, or duplicate the same investigation.",
		"- Answer UNRELATED if the surfaces and deliverables are disjoint with no shared mutable state, OR if the incoming request is an explicitly independent read-only review/audit (`Changes: none`) that intentionally requires a separate context without sharing your implementation history.",
	];
	if (priorBrief !== undefined) {
		sections.push(`<your-assigned-brief>\n${briefSummary(priorBrief)}\n</your-assigned-brief>`);
	}
	sections.push(
		`<incoming-swarm-request>\n${briefSummary(candidate)}\n</incoming-swarm-request>`,
		"Reply in EXACTLY 3 plain lines (no extra prose):",
		"VERDICT: RELATED or UNRELATED",
		"CURRENT_WORK: <concise summary of what you and your children are currently working on, including key files/targets>",
		"REASON: <concise explanation of why the incoming request relates/conflicts with your work, or why it is unrelated>",
	);
	return sections.join("\n\n");
}

function cleanValue(raw: string): string {
	return raw.trim().replace(/^[`*\s]+|[`*\s]+$/g, "");
}

export function parseConflictReply(id: string, rawText: string): ConflictProbeVerdict {
	const trimmed = rawText.trim();
	if (trimmed === "") return { kind: "probe_busy_or_uncertain", id, reason: "empty conflict probe reply" };

	if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
		try {
			const parsed: unknown = JSON.parse(trimmed);
			if (parsed && typeof parsed === "object") {
				const rec = parsed as Record<string, unknown>;
				const verdictRaw = typeof rec.verdict === "string" ? rec.verdict.trim().toUpperCase() : "";
				const currentWork = typeof rec.currentWork === "string" ? rec.currentWork.trim() : "";
				const reason = typeof rec.reason === "string" ? rec.reason.trim() : "";
				if (verdictRaw === "UNRELATED") return { kind: "unrelated", id, currentWork: currentWork || "(not stated)" };
				if (verdictRaw === "RELATED") {
					return { kind: "related", id, currentWork: currentWork || "(not stated)", reason: reason || "(no reason provided)" };
				}
			}
		} catch {}
	}

	const verdictMatch = /^\s*[*`>-]*\s*VERDICT\s*[*`]*\s*[:：]\s*[*`]*\s*(RELATED|UNRELATED)\b/im.exec(trimmed);
	if (!verdictMatch) {
		return { kind: "probe_busy_or_uncertain", id, reason: `unparseable conflict probe reply: ${trimmed.slice(0, 120)}` };
	}
	const verdict = (verdictMatch[1] ?? "").toUpperCase();
	const currentMatch = /^\s*[*`>-]*\s*CURRENT_WORK\s*[*`]*\s*[:：]\s*(.+)$/im.exec(trimmed);
	const reasonMatch = /^\s*[*`>-]*\s*REASON\s*[*`]*\s*[:：]\s*(.+)$/im.exec(trimmed);
	const currentWork = cleanValue(currentMatch?.[1] ?? "") || "(not stated)";
	const reason = cleanValue(reasonMatch?.[1] ?? "") || "(no reason provided)";
	if (verdict === "UNRELATED") return { kind: "unrelated", id, currentWork };
	return { kind: "related", id, currentWork, reason };
}

async function defaultProbeSession(ctx: ExtensionContext, ref: AgentRef, promptText: string, signal: AbortSignal): Promise<string> {
	const session = ref.session;
	if (!session || !isAgentViewSession(session)) {
		throw new Error("orchestrator session does not expose ephemeral side-turn surface");
	}
	const asker = callerSession(ctx);
	const refusal =
		asker === undefined ? "the asking session is not registered" : requestRefusal(asker, session.model, sideTurnEffort(session));
	if (refusal !== undefined) throw new Error(refusal);
	const { replyText } = await session.runEphemeralTurn({
		promptText,
		minimizeEffort: true,
		purpose: "swarm-conflict-probe",
		signal,
	});
	return replyText;
}

async function defaultJudgeBootingBrief(
	ctx: ExtensionContext,
	priorBrief: Brief,
	candidate: Brief,
	signal: AbortSignal,
): Promise<string | undefined> {
	if (LOW_EFFORT === undefined) return undefined;
	const prompt = [
		`<existing-orchestrator-brief>\n${briefSummary(priorBrief)}\n</existing-orchestrator-brief>`,
		`<incoming-swarm-request>\n${briefSummary(candidate)}\n</incoming-swarm-request>`,
	].join("\n\n");
	const reply = await completeRoleChain(
		ctx,
		DISPATCH_JUDGE_ROLES,
		BOOT_JUDGE_SYSTEM,
		prompt,
		LOW_EFFORT,
		signal,
		{ kind: "whole" },
		() => true,
	);
	return reply.kind === "text" ? reply.text : undefined;
}

function combineSignals(
	parentSignal: AbortSignal | undefined,
	timeoutMs: number,
): { readonly signal: AbortSignal; readonly cleanup: () => void } {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(new Error(`conflict probe timed out after ${timeoutMs}ms`)), timeoutMs);
	timer.unref?.();
	const onParentAbort = () => controller.abort(parentSignal?.reason ?? new Error("aborted"));
	if (parentSignal) {
		if (parentSignal.aborted) onParentAbort();
		else parentSignal.addEventListener("abort", onParentAbort, { once: true });
	}
	return {
		signal: controller.signal,
		cleanup: () => {
			clearTimeout(timer);
			parentSignal?.removeEventListener("abort", onParentAbort);
		},
	};
}

async function probeOneOrchestrator(
	ctx: ExtensionContext,
	candidate: Brief,
	target: RunningOrchestrator,
	parentSignal: AbortSignal | undefined,
	deps: ConflictProbeDeps,
): Promise<ConflictProbeVerdict> {
	const { ref, priorBrief } = target;
	const timeoutMs = deps.timeoutMs ?? PROBE_TIMEOUT_MS;
	const now = deps.now ?? Date.now;
	const probeSession = deps.probeSession ?? defaultProbeSession.bind(null, ctx);
	const judgeBootingBrief = deps.judgeBootingBrief ?? defaultJudgeBootingBrief;
	const { signal, cleanup } = combineSignals(parentSignal, timeoutMs);
	try {
		const session = ref.session;
		const readyForEphemeral =
			deps.probeSession !== undefined
				? session !== null || ref.status === "running"
				: session !== null && isAgentViewSession(session) && session.model !== undefined;

		if (readyForEphemeral) {
			const hasMessages = (session?.messages?.length ?? 0) > 0;
			const promptText = buildConflictProbePrompt(candidate, hasMessages ? undefined : priorBrief);
			const reply = await probeSession(ref, promptText, signal);
			return parseConflictReply(ref.id, reply);
		}

		const ageMs = Math.max(0, now() - ref.createdAt);
		if (priorBrief !== undefined && ageMs < BOOT_GRACE_MS) {
			const judged = await judgeBootingBrief(ctx, priorBrief, candidate, signal);
			if (judged !== undefined) return parseConflictReply(ref.id, judged);
		}

		return { kind: "probe_busy_or_uncertain", id: ref.id, reason: "orchestrator session not ready to answer a side turn" };
	} catch (error) {
		if (parentSignal?.aborted) throw error;
		return { kind: "probe_busy_or_uncertain", id: ref.id, reason: errorText(error) };
	} finally {
		cleanup();
	}
}

function isActive(id: string, parent: Pick<AgentSession, "asyncJobManager">, registry: AgentRegistryApi, now: () => number): boolean {
	const ref = registry.get(id);
	if (ref === undefined || parent.asyncJobManager?.getJob(id)?.status !== "running") return false;
	return ref.session !== null || now() - ref.createdAt < BOOT_GRACE_MS;
}

export async function evaluateOrchestratorConflicts(
	ctx: ExtensionContext,
	parent: Pick<AgentSession, "asyncJobManager">,
	candidate: Brief,
	briefs: Map<string, Brief> | undefined,
	parentSignal: AbortSignal | undefined,
	deps: ConflictProbeDeps = {},
): Promise<ConflictDecision> {
	const registry = deps.registry ?? AgentRegistry.global();
	const running = findRunningOrchestrators(ctx.agent.id, parent, briefs, registry);
	if (running.length === 0) return { kind: "allow", killed: [] };

	const verdicts = await Promise.all(
		running.map(async (target) => ({
			target,
			verdict: await probeOneOrchestrator(ctx, candidate, target, parentSignal, deps),
		})),
	);

	const related: Related[] = [];
	const uncertain: Uncertain[] = [];
	const killed: Stopped[] = [];
	const now = deps.now ?? Date.now;

	for (const { target, verdict } of verdicts) {
		switch (verdict.kind) {
			case "unrelated":
				break;
			case "related":
				related.push(verdict);
				break;
			case "probe_busy_or_uncertain":
				if (isActive(target.ref.id, parent, registry, now)) {
					uncertain.push(verdict);
					break;
				}
				await stopOrchestrator(parent, target.ref.id, briefs, registry);
				killed.push({ id: verdict.id, reason: verdict.reason });
				break;
			default: {
				const unreachable: never = verdict;
				return unreachable;
			}
		}
	}

	if (related.length > 0 || uncertain.length > 0) return { kind: "conflict", related, uncertain, killed };
	return { kind: "allow", killed };
}

export function formatKilledNotice(killed: readonly Stopped[]): string {
	if (killed.length === 0) return "";
	const lines = killed.map((item) => `- \`${item.id}\`: its session or job was gone or settled, so it was stopped (${item.reason})`);
	return `Stopped orchestrator(s) that were no longer running during the conflict check:\n${lines.join("\n")}`;
}

export function formatConflictReport(related: readonly Related[], uncertain: readonly Uncertain[], killed: readonly Stopped[]): string {
	const sections: string[] = [];
	if (related.length > 0) {
		sections.push(
			`New orchestrator not started: ${related.length} running orchestrator(s) reported overlap/conflict with this request. Reconsider whether to send a typed \`swarm_message\` to an existing orchestrator, narrow/re-scope this brief, wait for completion, or stop a conflicting orchestrator first.`,
			...related.map(
				(item) => `### Orchestrator \`${item.id}\`\n- Current work: ${item.currentWork}\n- Why related/conflicting: ${item.reason}`,
			),
		);
	}
	if (uncertain.length > 0) {
		sections.push(
			`New orchestrator not started: ${uncertain.length} running orchestrator(s) could not answer the conflict check (probe_busy_or_uncertain). They are still running and were not stopped. Wait for their results to arrive, or stop one explicitly with \`swarm_message\` kind \`stop\` and launch again.`,
			...uncertain.map((item) => `### Orchestrator \`${item.id}\`\n- Probe outcome: ${item.reason}`),
		);
	}
	const killedText = formatKilledNotice(killed);
	if (killedText !== "") sections.push(killedText);
	return sections.join("\n\n");
}
