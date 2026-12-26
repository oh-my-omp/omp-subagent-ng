import * as fs from "node:fs";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent";
import { type AgentRef, AgentRegistry, type AgentRegistryApi } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { isLocalAgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session-handle";
import { isRecord } from "../_shared/guards.ts";
import { canonicalizeModelId } from "./admission.ts";

export interface ChildFact {
	readonly id: string;
	readonly agent: string;
	readonly requestedModel: string | undefined;
	readonly actualModels: readonly string[];
	readonly fallback: boolean;
	readonly status: "done" | "failed" | "aborted" | "killed";
	readonly turns: number;
	readonly compactions: number;
	readonly judgeBounces: number;
}

export interface SessionSignals {
	readonly killedIds: Set<string>;
	flowCompleted: number;
	flowFailed: number;
	dispatchedCount: number;
}

export interface DispatchWindowLedger {
	readonly settledChildren: readonly ChildFact[];
	readonly killedIds: readonly string[];
	readonly flowCompleted: number;
	readonly flowFailed: number;
	readonly dispatchedCount: number;
	readonly hasActivity: boolean;
	readonly hasHighSignal: boolean;
}

export function createSessionSignals(): SessionSignals {
	return { killedIds: new Set(), flowCompleted: 0, flowFailed: 0, dispatchedCount: 0 };
}

export function resetSessionSignals(signals: SessionSignals): void {
	signals.killedIds.clear();
	signals.flowCompleted = 0;
	signals.flowFailed = 0;
	signals.dispatchedCount = 0;
}

const PLACEHOLDER_YIELD_ERRORS = new Set([
	"ignore",
	"ignored",
	"n/a",
	"none",
	"not applicable",
	"null",
	"placeholder",
	"undefined",
	"unused",
]);

export function isTerminalYieldInput(input: unknown): boolean {
	if (!isRecord(input)) return true;
	if (input.key !== undefined && input.key !== null) return false;
	if (Array.isArray(input.type)) return false;
	const hasData = input.data !== undefined && input.data !== null;
	const errText = typeof input.error === "string" ? input.error.trim() : "";
	if (errText !== "" && !(hasData && PLACEHOLDER_YIELD_ERRORS.has(errText.toLowerCase()))) return false;
	return true;
}

export function extractKilledProcId(toolName: string, input: unknown): string | undefined {
	if (toolName !== "write" || !isRecord(input) || typeof input.path !== "string") return undefined;
	const match = /^proc:\/\/([^/?#\s]+)\/kill$/i.exec(input.path.trim());
	return match?.[1];
}

function recordModel(target: Set<string>, raw: string | undefined): void {
	if (raw === undefined || raw.trim() === "") return;
	const parsed = canonicalizeModelId(raw);
	if (parsed.kind === "ok") target.add(parsed.modelId);
}

function isJudgeBounceText(text: string): boolean {
	return text.includes("完成度鉴定：") && text.includes("yield 被退回");
}

function messageTextOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		if (isRecord(block) && block.type === "text" && typeof block.text === "string") parts.push(block.text);
	}
	return parts.join("\n");
}

interface ParsedTranscriptFacts {
	readonly agent: string | undefined;
	readonly requestedModel: string | undefined;
	readonly actualModels: readonly string[];
	readonly fallback: boolean;
	readonly turns: number;
	readonly compactions: number;
	readonly judgeBounces: number;
}

function foldEntries(entries: readonly SessionEntry[]): ParsedTranscriptFacts {
	let agent: string | undefined;
	let requestedModel: string | undefined;
	const actualModels = new Set<string>();
	let fallback = false;
	let turns = 0;
	let compactions = 0;
	let judgeBounces = 0;

	for (const entry of entries) {
		if (entry.type === "session_init") {
			if (typeof entry.agent === "string" && entry.agent.trim() !== "") agent = entry.agent;
			if (typeof entry.resolvedModel === "string" && entry.resolvedModel.trim() !== "") {
				const canonical = canonicalizeModelId(entry.resolvedModel);
				requestedModel = canonical.kind === "ok" ? canonical.modelId : entry.resolvedModel;
			}
			continue;
		}
		if (entry.type === "model_change") {
			if (Reflect.get(entry, "resolvedModelIsFallback") === true) fallback = true;
			continue;
		}
		if (entry.type === "compaction") {
			compactions += 1;
			continue;
		}
		if (entry.type !== "message") continue;
		const msg = entry.message;
		if (msg.role === "assistant") {
			turns += 1;
			recordModel(actualModels, msg.model);
		} else if (msg.role === "toolResult" && msg.toolName === "yield" && msg.isError) {
			if (isJudgeBounceText(messageTextOf(msg.content))) judgeBounces += 1;
		}
	}

	const models = [...actualModels];
	if (!fallback && requestedModel !== undefined && models.length > 0 && models.some((m) => m !== requestedModel)) {
		fallback = true;
	}
	return { agent, requestedModel, actualModels: models, fallback, turns, compactions, judgeBounces };
}

function foldJsonlFile(sessionFile: string): ParsedTranscriptFacts | undefined {
	let raw: string;
	try {
		raw = fs.readFileSync(sessionFile, "utf8");
	} catch {
		return undefined;
	}
	let agent: string | undefined;
	let requestedModel: string | undefined;
	const actualModels = new Set<string>();
	let fallback = false;
	let turns = 0;
	let compactions = 0;
	let judgeBounces = 0;

	for (const line of raw.split("\n")) {
		const trimmed = line.trim();
		if (trimmed === "") continue;
		let parsed: unknown;
		try {
			parsed = JSON.parse(trimmed);
		} catch {
			continue;
		}
		if (!isRecord(parsed)) continue;
		switch (parsed.type) {
			case "session_init":
				if (typeof parsed.agent === "string" && parsed.agent.trim() !== "") agent = parsed.agent;
				if (typeof parsed.resolvedModel === "string" && parsed.resolvedModel.trim() !== "") {
					const canonical = canonicalizeModelId(parsed.resolvedModel);
					requestedModel = canonical.kind === "ok" ? canonical.modelId : parsed.resolvedModel;
				}
				break;
			case "model_change":
				if (parsed.resolvedModelIsFallback === true) fallback = true;
				break;
			case "compaction":
				compactions += 1;
				break;
			case "message": {
				const msg = parsed.message;
				if (!isRecord(msg)) break;
				if (msg.role === "assistant") {
					turns += 1;
					if (typeof msg.model === "string") recordModel(actualModels, msg.model);
				} else if (msg.role === "toolResult" && msg.toolName === "yield" && msg.isError === true) {
					if (isJudgeBounceText(messageTextOf(msg.content))) judgeBounces += 1;
				}
				break;
			}
		}
	}

	const models = [...actualModels];
	if (!fallback && requestedModel !== undefined && models.length > 0 && models.some((m) => m !== requestedModel)) {
		fallback = true;
	}
	return { agent, requestedModel, actualModels: models, fallback, turns, compactions, judgeBounces };
}

function statusOfRef(ref: AgentRef, killedIds: ReadonlySet<string>): ChildFact["status"] | undefined {
	if (killedIds.has(ref.id)) return "killed";
	switch (ref.status) {
		case "running":
			return undefined;
		case "aborted":
			return "aborted";
		case "parked":
		case "idle":
			return "done";
		default:
			return "failed";
	}
}

function extractChildFact(ref: AgentRef, killedIds: ReadonlySet<string>): ChildFact | undefined {
	const status = statusOfRef(ref, killedIds);
	if (status === undefined) return undefined;

	let parsed: ParsedTranscriptFacts | undefined;
	if (ref.session !== null && isLocalAgentSession(ref.session)) {
		parsed = foldEntries(ref.session.sessionManager.getBranch());
	} else if (ref.sessionFile !== null) {
		parsed = foldJsonlFile(ref.sessionFile);
	}

	const actualModels = new Set<string>(parsed?.actualModels ?? []);
	if (actualModels.size === 0 && ref.session?.model?.id) {
		recordModel(actualModels, ref.session.model.id);
	}
	if (actualModels.size === 0 && ref.history?.resolvedModel) {
		recordModel(actualModels, ref.history.resolvedModel);
	}

	return {
		id: ref.id,
		agent: parsed?.agent ?? ref.history?.agent ?? ref.displayName,
		requestedModel: parsed?.requestedModel ?? ref.history?.resolvedModel,
		actualModels: [...actualModels],
		fallback: (parsed?.fallback ?? false) || ref.history?.resolvedModelIsFallback === true,
		status,
		turns: parsed?.turns ?? 0,
		compactions: parsed?.compactions ?? 0,
		judgeBounces: parsed?.judgeBounces ?? 0,
	};
}

export function collectDispatchLedger(
	schedulerId: string,
	harvestedChildIds: ReadonlySet<string>,
	signals: SessionSignals,
	registry: AgentRegistryApi = AgentRegistry.global(),
): DispatchWindowLedger {
	const prefix = `${schedulerId}.`;
	const settledChildren: ChildFact[] = [];
	for (const ref of registry.list()) {
		if (ref.kind !== "sub" || ref.id === schedulerId) continue;
		if (ref.parentId !== schedulerId && !ref.id.startsWith(prefix)) continue;
		if (harvestedChildIds.has(ref.id)) continue;
		const fact = extractChildFact(ref, signals.killedIds);
		if (fact !== undefined) settledChildren.push(fact);
	}

	const killedIds = [...signals.killedIds];
	const hasHighSignal =
		killedIds.length > 0 ||
		signals.flowFailed > 0 ||
		settledChildren.some((child) => child.fallback || child.status !== "done" || child.judgeBounces > 0);
	const hasActivity = settledChildren.length > 0 || killedIds.length > 0 || signals.flowCompleted > 0 || signals.flowFailed > 0;

	return {
		settledChildren,
		killedIds,
		flowCompleted: signals.flowCompleted,
		flowFailed: signals.flowFailed,
		dispatchedCount: signals.dispatchedCount,
		hasActivity,
		hasHighSignal,
	};
}
