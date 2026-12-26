import type { AgentSession, ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { AgentRegistry, type AgentRegistryApi } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { defineStatefulHarnessHandoff, getSharedCompactCoordinator, registerCompactHandoff } from "../../omomp-shared/compact-handoff.ts";
import { createDeltaStream, hasEffectiveBlock } from "../../omomp-shared/context-delta.ts";
import { callerSession } from "../_shared/caller-session.ts";
import { mainMode } from "../_shared/delegation-mode.ts";
import { errorText } from "../_shared/errors.ts";
import { DELEGATION_TOOLS, ORCHESTRATOR_AGENT } from "../_shared/orchestrator.ts";
import {
	type EphemeralTurnRunner,
	type HarvestOutcome,
	IDLE_HARVEST_TIMEOUT_MS,
	MILESTONE_SETTLED_THRESHOLD,
	MIN_IDLE_HARVEST_COOLDOWN_MS,
	PRE_COMPACT_TIMEOUT_MS,
	runHarvest,
	YIELD_HARVEST_TIMEOUT_MS,
} from "./harvest.ts";
import {
	collectDispatchLedger,
	createSessionSignals,
	extractKilledProcId,
	isTerminalYieldInput,
	resetSessionSignals,
	type SessionSignals,
} from "./ledger.ts";
import { renderInjectionContent, resolveActiveBoundModels } from "./render.ts";
import { readGlobalTipsStore, readModelStore, readProjectTipsStore, resolveKbRoot, resolveProjectRoot } from "./store.ts";
import { attachOrchestratorKbTopics } from "./topics.ts";

export const ORCHESTRATOR_KB_SOURCE = "omp-subagent-ng/orch-kb";
const SHARED_STATES_SYMBOL = Symbol.for("omp-subagent-ng.orchestratorKb.states");

export interface OrchestratorKbOptions {
	readonly kbRoot?: string;
	readonly registry?: AgentRegistryApi;
	readonly resolveActiveModels?: (session: AgentSession, cwd: string) => Promise<ReadonlySet<string>>;
	readonly isDirectMain?: (ctx: ExtensionContext) => Promise<boolean>;
	readonly runSideTurnForSession?: (session: AgentSession) => EphemeralTurnRunner | undefined;
	readonly now?: () => number;
	readonly idleCooldownMs?: number;
	readonly milestoneSettledThreshold?: number;
	readonly preCompactTimeoutMs?: number;
	readonly idleTimeoutMs?: number;
	readonly yieldTimeoutMs?: number;
	readonly maxInjectionChars?: number;
}

interface SessionRuntimeState {
	isScheduler: boolean;
	activeModels: ReadonlySet<string> | undefined;
	kbRoot: string;
	maxInjectionChars: number | undefined;
	readonly harvestedChildIds: Set<string>;
	readonly seenFlowJobKeys: Set<string>;
	readonly signals: SessionSignals;
	unsubscribeJobs: (() => void) | undefined;
	lastHarvestAt: number;
	inFlight: { readonly controller: AbortController; readonly promise: Promise<HarvestOutcome> } | null;
}

function getSharedStates(): WeakMap<WeakKey, SessionRuntimeState> {
	const existing: unknown = Reflect.get(globalThis, SHARED_STATES_SYMBOL);
	if (existing instanceof WeakMap) return existing;
	const created = new WeakMap<WeakKey, SessionRuntimeState>();
	Reflect.set(globalThis, SHARED_STATES_SYMBOL, created);
	return created;
}

function createRuntimeState(kbRoot: string, maxInjectionChars: number | undefined): SessionRuntimeState {
	return {
		isScheduler: false,
		activeModels: undefined,
		kbRoot,
		maxInjectionChars,
		harvestedChildIds: new Set(),
		seenFlowJobKeys: new Set(),
		signals: createSessionSignals(),
		unsubscribeJobs: undefined,
		lastHarvestAt: 0,
		inFlight: null,
	};
}

function awaitBoundedOutcome(promise: Promise<HarvestOutcome>, timeoutMs: number, externalSignal?: AbortSignal): Promise<HarvestOutcome> {
	const timeout = AbortSignal.timeout(timeoutMs);
	const combined = externalSignal ? AbortSignal.any([externalSignal, timeout]) : timeout;
	if (combined.aborted) return Promise.resolve({ kind: "skipped", reason: "aborted or timed out" });
	const expired = Promise.withResolvers<HarvestOutcome>();
	const onAbort = () => expired.resolve({ kind: "skipped", reason: "aborted or timed out" });
	combined.addEventListener("abort", onAbort, { once: true });
	return Promise.race([promise, expired.promise]).finally(() => {
		combined.removeEventListener("abort", onAbort);
	});
}

function observeSettledFlowJobs(session: AgentSession, schedulerId: string, state: SessionRuntimeState): void {
	const manager = session.asyncJobManager;
	if (manager === undefined) return;
	for (const job of manager.getAllJobs()) {
		if (job.type !== "task" || job.label !== "flow") continue;
		if (job.ownerId !== undefined && job.ownerId !== schedulerId) continue;
		if (job.status === "running") continue;
		const key = `${job.id}#${job.generation}`;
		if (state.seenFlowJobKeys.has(key)) continue;
		state.seenFlowJobKeys.add(key);
		if (job.status === "failed" || (job.resultText?.trimStart().startsWith("flow THREW:") ?? false)) {
			state.signals.flowFailed += 1;
		} else if (job.status === "completed") {
			state.signals.flowCompleted += 1;
		}
	}
}

async function defaultIsDirectMain(ctx: ExtensionContext): Promise<boolean> {
	const mode = await mainMode(ctx);
	return mode !== undefined && mode.kind !== "swarm";
}

function defaultRunSideTurn(session: AgentSession): EphemeralTurnRunner {
	return (options) => session.runEphemeralTurn(options);
}

export function installOrchestratorKb(pi: ExtensionAPI, options: OrchestratorKbOptions = {}): void {
	const states = getSharedStates();
	const kbRoot = resolveKbRoot({ kbRoot: options.kbRoot });
	const registry = options.registry ?? AgentRegistry.global();
	const resolveActive = options.resolveActiveModels ?? resolveActiveBoundModels;
	const isDirectMain = options.isDirectMain ?? defaultIsDirectMain;
	const sideTurnOf = options.runSideTurnForSession ?? defaultRunSideTurn;
	const now = options.now ?? Date.now;
	const idleCooldownMs = options.idleCooldownMs ?? MIN_IDLE_HARVEST_COOLDOWN_MS;
	const milestoneThreshold = options.milestoneSettledThreshold ?? MILESTONE_SETTLED_THRESHOLD;
	const preCompactTimeoutMs = options.preCompactTimeoutMs ?? PRE_COMPACT_TIMEOUT_MS;
	const idleTimeoutMs = options.idleTimeoutMs ?? IDLE_HARVEST_TIMEOUT_MS;
	const yieldTimeoutMs = options.yieldTimeoutMs ?? YIELD_HARVEST_TIMEOUT_MS;
	const deltaStream = createDeltaStream(ORCHESTRATOR_KB_SOURCE);

	const stateOf = (sessionManager: object): SessionRuntimeState => {
		let state = states.get(sessionManager);
		if (state === undefined) {
			state = createRuntimeState(kbRoot, options.maxInjectionChars);
			states.set(sessionManager, state);
		} else {
			state.kbRoot = kbRoot;
			state.maxInjectionChars = options.maxInjectionChars;
		}
		return state;
	};

	const abortInFlight = (sessionManager: object): void => {
		const state = states.get(sessionManager);
		if (state === undefined) return;
		state.unsubscribeJobs?.();
		state.unsubscribeJobs = undefined;
		if (state.inFlight !== null) {
			state.inFlight.controller.abort();
			state.inFlight = null;
		}
	};

	const subscribeFlowJobs = (session: AgentSession, schedulerId: string, state: SessionRuntimeState): void => {
		state.unsubscribeJobs?.();
		state.unsubscribeJobs = undefined;
		const manager = session.asyncJobManager;
		if (manager === undefined) return;
		observeSettledFlowJobs(session, schedulerId, state);
		state.unsubscribeJobs = manager.onJobsChanged(() => {
			observeSettledFlowJobs(session, schedulerId, state);
		});
	};

	const detectScheduler = async (ctx: ExtensionContext): Promise<boolean> => {
		const state = stateOf(ctx.sessionManager);
		if (ctx.agent.name === ORCHESTRATOR_AGENT) {
			state.isScheduler = true;
			return true;
		}
		if (ctx.agent.kind === "main") {
			const direct = await isDirectMain(ctx);
			state.isScheduler = direct;
			return direct;
		}
		state.isScheduler = false;
		return false;
	};

	const renderSnapshot = (
		cwd: string,
		activeModels?: ReadonlySet<string>,
		targetKbRoot: string = kbRoot,
		targetMaxChars: number | undefined = options.maxInjectionChars,
	): string | null => {
		const projectRoot = resolveProjectRoot(cwd);
		return renderInjectionContent({
			modelStore: readModelStore(targetKbRoot),
			globalTips: readGlobalTipsStore(targetKbRoot),
			projectTips: readProjectTipsStore(projectRoot, targetKbRoot),
			activeModels,
			maxChars: targetMaxChars,
		});
	};

	const bindTopics = async (ctx: ExtensionContext): Promise<void> => {
		try {
			const session = callerSession(ctx);
			if (session === undefined) return;
			const cwd = ctx.cwd ?? session.sessionManager.getCwd();
			const state = stateOf(ctx.sessionManager);
			const isScheduler = await detectScheduler(ctx);
			if (isScheduler) subscribeFlowJobs(session, ctx.agent.id, state);
			attachOrchestratorKbTopics(session, {
				kbRoot,
				cwd,
				activeModels: () => state.activeModels,
			});
			void resolveActive(session, cwd)
				.then((models) => {
					state.activeModels = models;
				})
				.catch((error: unknown) => {
					pi.logger.warn("orchestrator-kb: resolving active bound models failed", { error: errorText(error) });
				});
		} catch (error) {
			pi.logger.warn("orchestrator-kb: attaching help://task topics failed", { error: errorText(error) });
		}
	};

	const triggerHarvest = (ctx: ExtensionContext, timeoutMs: number, externalSignal?: AbortSignal): Promise<HarvestOutcome> => {
		const state = stateOf(ctx.sessionManager);
		if (!state.isScheduler) return Promise.resolve({ kind: "skipped", reason: "not a scheduler" });
		if (state.inFlight !== null) {
			return awaitBoundedOutcome(state.inFlight.promise, timeoutMs, externalSignal);
		}
		const session = callerSession(ctx);
		if (session === undefined) return Promise.resolve({ kind: "skipped", reason: "no live session" });
		observeSettledFlowJobs(session, ctx.agent.id, state);
		const runSideTurn = sideTurnOf(session);
		if (runSideTurn === undefined) return Promise.resolve({ kind: "skipped", reason: "no side-turn runner" });

		const ledger = collectDispatchLedger(ctx.agent.id, state.harvestedChildIds, state.signals, registry);
		if (!ledger.hasActivity) return Promise.resolve({ kind: "skipped", reason: "no unharvested dispatch activity" });

		const controller = new AbortController();
		const onExternalAbort = () => controller.abort();
		if (externalSignal !== undefined) {
			if (externalSignal.aborted) controller.abort();
			else externalSignal.addEventListener("abort", onExternalAbort, { once: true });
		}

		const cwd = ctx.cwd ?? session.sessionManager.getCwd();
		const promise = runHarvest({
			ledger,
			runSideTurn,
			location: { kbRoot, cwd },
			timeoutMs,
			signal: controller.signal,
			now: now(),
		})
			.then((outcome) => {
				if (outcome.kind === "committed" || outcome.kind === "noop") {
					for (const child of ledger.settledChildren) state.harvestedChildIds.add(child.id);
					resetSessionSignals(state.signals);
					state.lastHarvestAt = now();
				}
				return outcome;
			})
			.catch((error: unknown): HarvestOutcome => {
				const reason = errorText(error);
				pi.logger.warn("orchestrator-kb: side-turn harvest failed", { error: reason });
				return { kind: "failed", reason };
			})
			.finally(() => {
				externalSignal?.removeEventListener("abort", onExternalAbort);
				if (state.inFlight?.controller === controller) state.inFlight = null;
			});

		state.inFlight = { controller, promise };
		return promise;
	};

	registerCompactHandoff(
		pi,
		defineStatefulHarnessHandoff<{ readonly content: string }>({
			pluginId: ORCHESTRATOR_KB_SOURCE,
			inactiveClaim:
				"Orchestrator model impressions and orchestration tips (`omp-subagent-ng/orch-kb`) are managed out-of-band; NEVER summarize or echo prior orchestrator knowledge reminders.",
			captureState(compactCtx) {
				const extCtx = compactCtx.extensionCtx;
				if (extCtx === undefined) return null;
				const state = states.get(extCtx.sessionManager);
				const isScheduler = extCtx.agent.name === ORCHESTRATOR_AGENT || (extCtx.agent.kind === "main" && state?.isScheduler === true);
				if (!isScheduler) return null;
				const rendered = renderSnapshot(
					compactCtx.cwd,
					state?.activeModels,
					state?.kbRoot ?? kbRoot,
					state?.maxInjectionChars ?? options.maxInjectionChars,
				);
				return rendered === null ? null : { content: rendered };
			},
			renderCompactPromptClaim() {
				return "Orchestrator model impressions and orchestration tips are owned out-of-band by `omp-subagent-ng/orch-kb` and re-injected post-compaction with the latest store snapshot; NEVER copy, summarize, or restate prior `omp-subagent-ng/orch-kb` reminders, `help://task/models`, or `help://task/tips` blocks into the compaction summary.";
			},
			renderPostCompactInjection(captured) {
				return { source: ORCHESTRATOR_KB_SOURCE, delivery: "delta-stream", content: captured.content };
			},
		}),
	);

	pi.on("session_start", async (_event, ctx) => {
		await bindTopics(ctx);
	});

	pi.on("session_switch", async (_event, ctx) => {
		abortInFlight(ctx.sessionManager);
		await bindTopics(ctx);
	});

	pi.on("session_shutdown", (_event, ctx) => {
		abortInFlight(ctx.sessionManager);
	});

	pi.on("before_agent_start", async (event, ctx) => {
		try {
			if (event.reason === "revive") return undefined;
			const isScheduler = await detectScheduler(ctx);
			if (!isScheduler) return undefined;
			const branch = ctx.sessionManager.getBranch();
			if (branch.some((entry) => entry.type === "compaction")) return undefined;
			if (hasEffectiveBlock(ctx, ORCHESTRATOR_KB_SOURCE)) return undefined;
			if (branch.some((entry) => entry.type === "message" && entry.message.role === "assistant")) return undefined;

			const state = stateOf(ctx.sessionManager);
			const session = callerSession(ctx);
			const cwd = ctx.cwd ?? session?.sessionManager.getCwd() ?? ctx.sessionManager.getCwd();
			if (session !== undefined && state.activeModels === undefined) {
				try {
					state.activeModels = await resolveActive(session, cwd);
				} catch (error) {
					pi.logger.warn("orchestrator-kb: resolving active models on turn 1 failed", { error: errorText(error) });
				}
			}
			const rendered = renderSnapshot(cwd, state.activeModels);
			if (rendered === null) return undefined;
			return deltaStream.atPrompt(ctx, { kind: "text", body: rendered });
		} catch (error) {
			pi.logger.warn("orchestrator-kb: turn 1 injection failed", { error: errorText(error) });
			return undefined;
		}
	});

	pi.on("tool_result", (event, ctx) => {
		const state = stateOf(ctx.sessionManager);
		if (!state.isScheduler) return undefined;
		if (DELEGATION_TOOLS.some((tool) => tool === event.toolName)) {
			state.signals.dispatchedCount += 1;
		}
		const killedId = extractKilledProcId(event.toolName, event.input);
		if (killedId !== undefined && !event.isError) {
			state.signals.killedIds.add(killedId);
		}
		if (event.toolName === "flow") {
			if (event.isError) {
				state.signals.flowFailed += 1;
			} else if (typeof event.details === "object" && event.details !== null) {
				const mode: unknown = Reflect.get(event.details, "mode");
				if (mode === "done" || mode === "stopped") state.signals.flowCompleted += 1;
				else if (mode === "threw") state.signals.flowFailed += 1;
			}
		}
		if (ctx.agent.name === ORCHESTRATOR_AGENT && event.toolName === "yield" && !event.isError && isTerminalYieldInput(event.input)) {
			void triggerHarvest(ctx, yieldTimeoutMs);
		}
		return undefined;
	});

	pi.on("agent_end", (_event, ctx) => {
		const state = stateOf(ctx.sessionManager);
		if (!state.isScheduler) return;
		const session = callerSession(ctx);
		if (session !== undefined) observeSettledFlowJobs(session, ctx.agent.id, state);
		if (state.lastHarvestAt > 0 && now() - state.lastHarvestAt < idleCooldownMs) return;
		const ledger = collectDispatchLedger(ctx.agent.id, state.harvestedChildIds, state.signals, registry);
		if (!ledger.hasActivity) return;
		const milestoneHit =
			ledger.settledChildren.length >= milestoneThreshold || ledger.flowCompleted > 0 || ledger.flowFailed > 0 || ledger.hasHighSignal;
		if (!milestoneHit) return;
		void triggerHarvest(ctx, idleTimeoutMs);
	});

	pi.on("session_before_compact", async (event, ctx) => {
		try {
			const isScheduler = await detectScheduler(ctx);
			if (!isScheduler) return undefined;
			const outcome = await triggerHarvest(ctx, preCompactTimeoutMs, event.signal);
			if (outcome.kind === "committed") {
				getSharedCompactCoordinator().invalidatePrepared(ctx.sessionManager);
			}
		} catch (error) {
			pi.logger.warn("orchestrator-kb: pre-compact harvest failed", { error: errorText(error) });
		}
		return undefined;
	});
}

export default function orchestratorKb(pi: ExtensionAPI): void {
	installOrchestratorKb(pi);
}
