import * as fs from "node:fs";
import * as path from "node:path";
import { type AgentTool, type StreamFn, ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import {
	type Context,
	type Message,
	type Model,
	type SimpleStreamOptions,
	serviceTierFamily,
	type Tool,
	type ToolChoice,
} from "@oh-my-pi/pi-ai";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent";
import { describeModelCompactionPoint } from "@oh-my-pi/pi-coding-agent/session/model-compaction-threshold";
import { cfgProvidersCacheRetention } from "@oh-my-pi/pi-coding-agent/session/settings";
import { readOptional } from "../_shared/session-files.ts";
import { parkedFilePath, parsePortableSource } from "./replica-file.ts";

type ModelKey = Pick<Model, "provider" | "id">;

/**
 * Plain data only: the agent loop hands providers spread copies of
 * the live AgentTools, whose execute closures and session fields would keep a
 * disposed session reachable for as long as the snapshot lives.
 */
export type RequestSnapshot = {
	readonly model: ModelKey;
	readonly context: Pick<Context, "systemPrompt" | "messages" | "tools" | "inactiveTools">;
	readonly options: Pick<
		SimpleStreamOptions,
		"reasoning" | "disableReasoning" | "serviceTier" | "temperature" | "maxTokens" | "cacheRetention" | "sessionId" | "promptCacheKey"
	>;
};

type ObservedRequest = { readonly request: RequestSnapshot; response: number | undefined };

export type ContextFragment = { readonly path: string; readonly text: string };

const requests = new WeakMap<AgentSession, ObservedRequest>();
const observed = new WeakSet<AgentSession>();
const liveSessions = new Map<string, AgentSession>();
const replicatedContext = new WeakMap<AgentSession, readonly ContextFragment[]>();

function promptContextFiles(session: AgentSession, prompt: readonly string[] | undefined): ContextFragment[] {
	const inherited = replicatedContext.get(session);
	if (inherited) return [...inherited];
	const built = session.systemPromptSources;
	if (!built || !prompt) return [];
	return built.sources.flatMap((source) => {
		const block = built.blocks[source.block];
		if (source.kind !== "instruction-files" || block === undefined) return [];
		const text = block.slice(source.start, source.end);
		return prompt.some((sent) => sent.includes(text)) ? [{ path: source.label, text }] : [];
	});
}

export type ContextLoad =
	| { readonly kind: "measured"; readonly tokens: number; readonly compactAt: number }
	| { readonly kind: "unmeasured" };

export type SourceRequest = {
	readonly request: RequestSnapshot;
	readonly response: number | undefined;
	readonly systemPrompt: readonly string[];
	readonly contextFiles: readonly ContextFragment[];
	readonly thinkingLevel: AgentSession["thinkingLevel"];
	readonly load: ContextLoad;
};

function contextLoad(session: AgentSession): ContextLoad {
	const model = session.model;
	const tokens = session.getContextUsage()?.tokens;
	const compactAt = model ? describeModelCompactionPoint(session.settings, model).tokens : undefined;
	return tokens !== undefined && compactAt !== undefined && compactAt > 0
		? { kind: "measured", tokens, compactAt }
		: { kind: "unmeasured" };
}

export type PortableSource = SourceRequest & { readonly cwd: string };

export type ParkedRequest = PortableSource & { readonly response: number };

type SourceRequestResult =
	| { readonly kind: "ready"; readonly source: SourceRequest }
	| { readonly kind: "unavailable"; readonly reason: string };

export type SharedSource =
	| { readonly kind: "ready"; readonly source: PortableSource }
	| { readonly kind: "unavailable"; readonly reason: string };

export async function parkedRequest(file: string): Promise<ParkedRequest | undefined> {
	const text = await readOptional(parkedFilePath(file));
	if (text === undefined) return undefined;
	const source = parsePortableSource(JSON.parse(text));
	const { response } = source;
	return response === undefined ? undefined : { ...source, response };
}

export function observedHere(session: AgentSession): boolean {
	return observed.has(session);
}

function wireTool(tool: Tool): Tool {
	const { name, description, parameters, strict, deferLoading, customFormat, customWireName, native, examples } = tool;
	return {
		name,
		description,
		parameters,
		...(strict !== undefined ? { strict } : {}),
		...(deferLoading !== undefined ? { deferLoading } : {}),
		...(customFormat !== undefined ? { customFormat } : {}),
		...(customWireName !== undefined ? { customWireName } : {}),
		...(native !== undefined ? { native } : {}),
		...(examples !== undefined ? { examples } : {}),
	};
}

function effectiveCacheRetention(
	session: AgentSession,
	explicit: SimpleStreamOptions["cacheRetention"],
): SimpleStreamOptions["cacheRetention"] {
	if (explicit !== undefined) return explicit;
	const configured = cfgProvidersCacheRetention.get(session.settings);
	return configured === "auto" ? undefined : configured;
}

export function observeRequests(session: AgentSession, warn: (message: string, error: unknown) => void): void {
	if (observed.has(session)) return;
	observed.add(session);
	const file = session.sessionManager.getSessionFile();
	if (file) {
		liveSessions.set(file, session);
		fs.rmSync(parkedFilePath(file), { force: true });
	}
	session.addDisposer(() => {
		const latest = requests.get(session);
		requests.delete(session);
		const at = session.sessionManager.getSessionFile();
		if (file && liveSessions.get(file) === session) liveSessions.delete(file);
		if (!at || latest?.response === undefined) return;
		const parked: ParkedRequest = {
			request: latest.request,
			response: latest.response,
			systemPrompt: [...session.systemPrompt],
			contextFiles: promptContextFiles(session, latest.request.context.systemPrompt),
			thinkingLevel: session.thinkingLevel,
			load: contextLoad(session),
			cwd: session.sessionManager.getCwd(),
		};
		try {
			const target = parkedFilePath(at);
			fs.mkdirSync(path.dirname(target), { recursive: true });
			fs.writeFileSync(target, JSON.stringify(parked));
		} catch (error) {
			warn("fork_task: keeping the parked session's request failed; forking it needs a wake first", error);
		}
	});
	const stream = session.agent.streamFn;
	// CACHE-PREFIX-EXEMPT(wire-request): observes the session's live wire request bytes without mutating them so fork_task can replicate the parent's cached prefix
	session.agent.streamFn = (model, context, options) => {
		const latest: ObservedRequest = {
			request: {
				model: { provider: model.provider, id: model.id },
				context: {
					systemPrompt: context.systemPrompt,
					messages: context.messages,
					tools: context.tools?.map(wireTool),
					...(context.inactiveTools !== undefined ? { inactiveTools: context.inactiveTools.map(wireTool) } : {}),
				},
				options: {
					reasoning: options?.reasoning,
					disableReasoning: options?.disableReasoning,
					serviceTier: options?.serviceTier,
					temperature: options?.temperature,
					maxTokens: options?.maxTokens,
					cacheRetention: effectiveCacheRetention(session, options?.cacheRetention),
					sessionId: options?.sessionId,
					promptCacheKey: options?.promptCacheKey,
				},
			},
			response: undefined,
		};
		requests.set(session, latest);
		const events = stream(model, context, options);
		Promise.resolve(events)
			.then((started) => started.result())
			.then(
				(message) => {
					latest.response = message.timestamp;
				},
				() => {},
			);
		return events;
	};
}

export type ForkNotice = { readonly entryId: string; readonly timestamp: number };

type Replay = { readonly kind: "prefix"; readonly response: number | undefined; readonly notice: ForkNotice } | { readonly kind: "own" };

export type Replica = {
	readonly request: RequestSnapshot;
	readonly systemPrompt: readonly string[];
	readonly contextFiles: readonly ContextFragment[];
	readonly cwd: string;
	readonly sourceModel: string;
	readonly sourceAgent?: string;
	readonly replay: Replay;
	readonly inheritReasoning: boolean;
};

type Capture = Omit<Replica, "replay"> & { readonly response: number | undefined };

export function liveRequest(session: AgentSession): SourceRequestResult {
	const latest = requests.get(session);
	if (!latest) return { kind: "unavailable", reason: "it has not sent a model request in this OMP process since fork capture loaded" };
	return {
		kind: "ready",
		source: {
			request: latest.request,
			response: latest.response,
			systemPrompt: [...session.systemPrompt],
			contextFiles: promptContextFiles(session, latest.request.context.systemPrompt),
			thinkingLevel: session.thinkingLevel,
			load: contextLoad(session),
		},
	};
}

export async function shareSource(file: string): Promise<SharedSource | undefined> {
	const session = liveSessions.get(file);
	if (!session) return undefined;
	const live = liveRequest(session);
	if (live.kind === "unavailable") return live;
	await session.sessionManager.ensureOnDisk();
	await session.sessionManager.flush();
	return { kind: "ready", source: { ...live.source, cwd: session.sessionManager.getCwd() } };
}

export function captureReplica(source: PortableSource, options: { readonly inheritReasoning: boolean }): Capture {
	const { request, thinkingLevel: level } = source;
	return {
		request,
		response: source.response,
		systemPrompt: source.systemPrompt,
		contextFiles: source.contextFiles,
		cwd: source.cwd,
		sourceModel: `${request.model.provider}/${request.model.id}${level ? `:${level}` : ""}`,
		inheritReasoning: options.inheritReasoning,
	};
}

type PrefixReplay = Extract<Replay, { kind: "prefix" }>;

function childStart(messages: readonly Message[], replay: PrefixReplay): number {
	const noticeTimestamp = replay.notice.timestamp;
	const { response } = replay;
	let notice = -1;
	let anchor = -1;
	let anchors = 0;
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index]!;
		const isNotice = message.role === "developer" && message.timestamp === noticeTimestamp;
		if (notice === -1) {
			if (isNotice) notice = index;
			continue;
		}
		if (isNotice) throw new Error("fork_task: the fork notice is ambiguous in the child context");
		if (message.role !== "assistant" || message.timestamp !== response) continue;
		anchor = index;
		anchors++;
	}
	if (notice === -1) throw new Error("fork_task: the fork notice is missing from the child context");
	if (response === undefined) return notice;
	return anchors === 1 ? anchor : notice;
}

function replaysPrefix(session: AgentSession, notice: ForkNotice): boolean {
	const branch = session.sessionManager.getBranchView();
	for (let index = branch.length - 1; index >= 0; index--) {
		const entry = branch[index]!;
		if (entry.type === "compaction") return false;
		if (entry.id === notice.entryId) return true;
	}
	return false;
}

function replicatedMessages(session: AgentSession, replay: Replay, source: readonly Message[], current: Message[]): Message[] {
	switch (replay.kind) {
		case "own":
			return current;
		case "prefix": {
			if (!replaysPrefix(session, replay.notice)) return current;
			const start = childStart(current, replay);
			const merged: Message[] = new Array(source.length + current.length - start);
			for (let index = 0; index < source.length; index++) merged[index] = source[index]!;
			for (let index = source.length, tail = start; tail < current.length; index++, tail++) merged[index] = current[tail]!;
			return merged;
		}
		default: {
			const unreachable: never = replay;
			return unreachable;
		}
	}
}

function sameModel(a: ModelKey, b: ModelKey): boolean {
	return a.provider === b.provider && a.id === b.id;
}

function forcedToolName(choice: ToolChoice | undefined): string | undefined {
	if (choice === undefined || typeof choice === "string") return undefined;
	switch (choice.type) {
		case "tool":
			return choice.name;
		case "function":
			return "name" in choice ? choice.name : choice.function.name;
		case "computer":
			return undefined;
		default: {
			const unreachable: never = choice;
			return unreachable;
		}
	}
}

type WireTools = { readonly tools: Tool[] | undefined; readonly toolChoice: ToolChoice | undefined };

// Never force a tool the source declaration lacks: the executor pins its final reminder to the child's own `yield`.
function wireTools(source: Tool[] | undefined, choice: ToolChoice | undefined): WireTools {
	const forced = forcedToolName(choice);
	const declared = forced === undefined || (source?.some((tool) => tool.name === forced) ?? false);
	return { tools: source, toolChoice: declared ? choice : undefined };
}

function hasForkNotice(messages: readonly Message[], noticeTimestamp: number): boolean {
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index]!;
		if (message.role === "developer" && message.timestamp === noticeTimestamp) return true;
	}
	return false;
}

function matchesSourceMessage(left: Message, right: Message): boolean {
	if (left.role !== right.role || left.timestamp !== right.timestamp) return false;
	if (left.role === "toolResult" && right.role === "toolResult") return left.toolCallId === right.toolCallId;
	return true;
}

function sourcePrefixSlice(source: readonly Message[], replay: PrefixReplay, current: readonly Message[]): Message[] | undefined {
	const last = current.at(-1);
	if (!last) return undefined;
	if (replay.response !== undefined && last.role === "assistant" && last.timestamp === replay.response) {
		return [...source, last];
	}
	let match = -1;
	for (let index = source.length - 1; index >= 0; index--) {
		if (!matchesSourceMessage(source[index]!, last)) continue;
		if (match !== -1) return undefined;
		match = index;
	}
	return match === -1 ? undefined : source.slice(0, match + 1);
}

function replicatedSideMessages(session: AgentSession, replay: Replay, source: readonly Message[], current: Message[]): Message[] {
	switch (replay.kind) {
		case "own":
			return current;
		case "prefix": {
			if (!replaysPrefix(session, replay.notice)) return current;
			if (hasForkNotice(current, replay.notice.timestamp)) return replicatedMessages(session, replay, source, current);
			return sourcePrefixSlice(source, replay, current) ?? current;
		}
		default: {
			const unreachable: never = replay;
			return unreachable;
		}
	}
}

function replicateContext(session: AgentSession, replica: Replica, current: Context, tools: Tool[] | undefined): Context {
	const source = replica.request.context;
	return {
		...current,
		systemPrompt: source.systemPrompt,
		tools,
		inactiveTools: source.inactiveTools,
		messages: replicatedMessages(session, replica.replay, source.messages, current.messages),
	};
}

function replicateSideContext(session: AgentSession, replica: Replica, current: Context, tools: Tool[] | undefined): Context {
	const source = replica.request.context;
	return {
		...current,
		systemPrompt: source.systemPrompt,
		tools,
		inactiveTools: source.inactiveTools,
		messages: replicatedSideMessages(session, replica.replay, source.messages, current.messages),
	};
}

export type OwnYield = { readonly tool: AgentTool; readonly declared: boolean };

export function applyReplica(session: AgentSession, replica: Replica): OwnYield | undefined {
	const yieldTool = session.agent.state.tools.find((tool) => tool.name === "yield");
	const systemPrompt = [...replica.systemPrompt];
	replicatedContext.set(session, replica.contextFiles);
	const detach = session.agent.addBeforeModelCallHook(() => {
		// CACHE-PREFIX-EXEMPT(system-prompt): restores the source request's frozen system prompt before every model call, so the fork child shares the source's cached prefix
		session.agent.setSystemPrompt(systemPrompt);
	});
	session.addDisposer(detach);

	const source = replica.request;
	if (session.model && sameModel(session.model, source.model)) {
		cfgProvidersCacheRetention.override(session.settings, source.options.cacheRetention ?? "auto");
		if (replica.inheritReasoning) {
			const level = source.options.disableReasoning ? ThinkingLevel.Off : source.options.reasoning;
			if (level !== undefined) {
				session.setThinkingLevel(level, false);
			}
		}
		const tierFamily = serviceTierFamily(session.model);
		if (tierFamily !== undefined && session.effectiveServiceTier(session.model) !== source.options.serviceTier) {
			session.setServiceTierFamily(tierFamily, source.options.serviceTier);
		}
		const promptCacheKey = source.options.promptCacheKey ?? source.options.sessionId;
		if (promptCacheKey !== undefined) {
			session.agent.promptCacheKey = promptCacheKey;
		}
	}

	const rawConverted = new WeakMap<Message[], Message[]>();
	const convertMessagesToLlm = session.convertMessagesToLlm.bind(session);
	// CACHE-PREFIX-EXEMPT(wire-request): aligns side requests and remote compaction with the replicated parent prefix so they hit the live turn's prompt cache
	session.convertMessagesToLlm = async (messages, signal, model) => {
		const converted = await convertMessagesToLlm(messages, signal, model);
		const replicated = replicatedSideMessages(session, replica.replay, source.context.messages, converted);
		if (replicated === converted) return converted;
		rawConverted.set(replicated, converted);
		return replicated;
	};

	const buildSideRequestContext = session.agent.buildSideRequestContext.bind(session.agent);
	// CACHE-PREFIX-EXEMPT(wire-request): aligns side requests and remote compaction with the replicated parent prefix so they hit the live turn's prompt cache
	session.agent.buildSideRequestContext = async (llmMessages, sideSystemPrompt, signal) => {
		const raw = rawConverted.get(llmMessages) ?? llmMessages;
		const built = await buildSideRequestContext(raw, sideSystemPrompt, signal);
		return replicateSideContext(session, replica, built, source.context.tools);
	};

	const stream = session.agent.streamFn;
	const wrap: StreamFn = (model, context, options) => {
		const wire = wireTools(source.context.tools, options?.toolChoice);
		const replicated = replicateContext(session, replica, context, wire.tools);
		if (!sameModel(model, source.model)) {
			return stream(model, replicated, { ...options, toolChoice: wire.toolChoice, parentSessionId: source.options.sessionId });
		}
		return stream(model, replicated, {
			...options,
			toolChoice: wire.toolChoice,
			...(replica.inheritReasoning ? { reasoning: source.options.reasoning, disableReasoning: source.options.disableReasoning } : {}),
			serviceTier: source.options.serviceTier,
			temperature: source.options.temperature,
			maxTokens: source.options.maxTokens,
			cacheRetention: source.options.cacheRetention,
			promptCacheKey: source.options.promptCacheKey ?? source.options.sessionId,
			parentSessionId: source.options.sessionId,
		});
	};
	// CACHE-PREFIX-EXEMPT(wire-request): replays the source request's frozen wire prefix, tool declarations, and cache options so the fork child hits the parent's prompt cache
	session.agent.streamFn = wrap;
	return yieldTool && { tool: yieldTool, declared: source.context.tools?.some((tool) => tool.name === "yield") ?? false };
}
