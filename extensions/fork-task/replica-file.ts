import * as fs from "node:fs/promises";
import * as path from "node:path";
import { z } from "@oh-my-pi/omptype/zod";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { CacheRetention, Message, ServiceTier, Tool } from "@oh-my-pi/pi-ai";
import { type Effort, THINKING_EFFORTS } from "@oh-my-pi/pi-catalog";
import { isRecord } from "../_shared/guards.ts";
import { readOptional, sessionArtifactsDir } from "../_shared/session-files.ts";
import type { PortableSource, Replica, RequestSnapshot } from "./replica.ts";

const SERVICE_TIERS: Readonly<Record<ServiceTier, true>> = {
	auto: true,
	default: true,
	flex: true,
	scale: true,
	priority: true,
	ultrafast: true,
};
const CACHE_RETENTIONS: Readonly<Record<CacheRetention, true>> = { none: true, short: true, long: true };

const isServiceTier = (value: string): value is ServiceTier => Object.hasOwn(SERVICE_TIERS, value);
const isCacheRetention = (value: string): value is CacheRetention => Object.hasOwn(CACHE_RETENTIONS, value);
const isEffort = (value: string): value is Effort => THINKING_EFFORTS.some((effort) => effort === value);

function isBlockList(value: unknown): boolean {
	return Array.isArray(value) && value.every((block) => isRecord(block) && typeof block.type === "string");
}

function isMessage(value: unknown): value is Message {
	if (!isRecord(value) || typeof value.timestamp !== "number") return false;
	switch (value.role) {
		case "user":
		case "developer":
			return typeof value.content === "string" || isBlockList(value.content);
		case "assistant":
			return (
				isBlockList(value.content) &&
				typeof value.api === "string" &&
				typeof value.provider === "string" &&
				typeof value.model === "string" &&
				isRecord(value.usage) &&
				typeof value.stopReason === "string"
			);
		case "toolResult":
			return (
				isBlockList(value.content) &&
				typeof value.toolCallId === "string" &&
				typeof value.toolName === "string" &&
				typeof value.isError === "boolean"
			);
		default:
			return false;
	}
}

function isTool(value: unknown): value is Tool {
	return isRecord(value) && typeof value.name === "string" && typeof value.description === "string";
}

function malformed(field: string): never {
	throw new Error(`fork_task: the saved request's ${field} is malformed`);
}

function member<T extends string>(value: string | undefined, guard: (value: string) => value is T, field: string): T | undefined {
	if (value === undefined || guard(value)) return value;
	return malformed(field);
}

function each<T>(values: readonly unknown[], guard: (value: unknown) => value is T, field: string): T[] {
	return values.map((value) => (guard(value) ? value : malformed(field)));
}

const requestSchema = z.object({
	model: z.object({ provider: z.string(), id: z.string() }),
	context: z.object({
		systemPrompt: z.array(z.string()).optional(),
		messages: z.array(z.unknown()),
		tools: z.array(z.unknown()).optional(),
		inactiveTools: z.array(z.unknown()).optional(),
	}),
	options: z.object({
		reasoning: z.string().optional(),
		disableReasoning: z.boolean().optional(),
		serviceTier: z.string().optional(),
		temperature: z.number().optional(),
		maxTokens: z.number().optional(),
		cacheRetention: z.string().optional(),
		sessionId: z.string().optional(),
		promptCacheKey: z.string().optional(),
	}),
});

function parseRequest(value: unknown): RequestSnapshot {
	const { model, context, options } = requestSchema.parse(value);
	return {
		model,
		context: {
			systemPrompt: context.systemPrompt,
			messages: each(context.messages, isMessage, "messages"),
			tools: context.tools && each(context.tools, isTool, "tools"),
			...(context.inactiveTools !== undefined ? { inactiveTools: each(context.inactiveTools, isTool, "inactiveTools") } : {}),
		},
		options: {
			...options,
			reasoning: member(options.reasoning, isEffort, "reasoning"),
			serviceTier: member(options.serviceTier, isServiceTier, "serviceTier"),
			cacheRetention: member(options.cacheRetention, isCacheRetention, "cacheRetention"),
		},
	};
}

const replaySchema = z.union([
	z.object({
		kind: z.literal("prefix"),
		response: z.number().optional(),
		notice: z.object({ entryId: z.string(), timestamp: z.number() }),
	}),
	z.object({ kind: z.literal("own") }),
]);

const contextFilesSchema = z.array(z.object({ path: z.string(), text: z.string() }));

const portableSchema = z.object({
	request: z.unknown(),
	systemPrompt: z.array(z.string()),
	contextFiles: contextFilesSchema,
	cwd: z.string(),
	sourceModel: z.string(),
	sourceAgent: z.string().optional(),
	replay: replaySchema,
	inheritReasoning: z.boolean(),
});

const thinkingLevels: readonly string[] = Object.values(ThinkingLevel);

function isThinkingLevel(value: string): value is ThinkingLevel {
	return thinkingLevels.includes(value);
}

const loadSchema = z.union([
	z.object({ kind: z.literal("measured"), tokens: z.number(), compactAt: z.number() }),
	z.object({ kind: z.literal("unmeasured") }),
]);

const portableSourceSchema = z.object({
	request: z.unknown(),
	response: z.number().optional(),
	systemPrompt: z.array(z.string()),
	contextFiles: contextFilesSchema,
	thinkingLevel: z.string().optional(),
	load: loadSchema,
	cwd: z.string(),
});

export async function writeReplicaFile(file: string, replica: Replica): Promise<void> {
	await fs.mkdir(path.dirname(file), { recursive: true });
	await fs.writeFile(file, JSON.stringify(replica));
}

export async function readReplicaFile(file: string): Promise<Replica | undefined> {
	const text = await readOptional(file);
	if (text === undefined) return undefined;
	const { request, replay, sourceAgent, ...rest } = portableSchema.parse(JSON.parse(text));
	return {
		...rest,
		...(sourceAgent !== undefined ? { sourceAgent } : {}),
		request: parseRequest(request),
		replay: replay.kind === "prefix" ? { kind: "prefix", response: replay.response, notice: replay.notice } : replay,
	};
}

export function parkedFilePath(sessionFile: string): string {
	return path.join(sessionArtifactsDir(sessionFile), "fork-task.request.json");
}

export function parsePortableSource(value: unknown): PortableSource {
	const { request, response, thinkingLevel, ...rest } = portableSourceSchema.parse(value);
	if (thinkingLevel !== undefined && !isThinkingLevel(thinkingLevel)) throw new Error(`unknown thinking level \`${thinkingLevel}\``);
	return {
		...rest,
		request: parseRequest(request),
		response,
		thinkingLevel,
	};
}
