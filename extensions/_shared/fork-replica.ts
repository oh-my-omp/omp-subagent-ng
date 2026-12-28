import * as path from "node:path";
import { z } from "@oh-my-pi/omptype/zod";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import { readOptional, sessionArtifactsDir } from "./session-files.ts";

export function replicaFilePath(childFile: string): string {
	return path.join(sessionArtifactsDir(childFile), "fork-task.replica.json");
}

export function parkedFilePath(sessionFile: string): string {
	return path.join(sessionArtifactsDir(sessionFile), "fork-task.request.json");
}

const parkedLevelSchema = z.object({
	request: z.object({ model: z.object({ provider: z.string(), id: z.string() }) }),
	thinkingLevel: z.string().optional(),
});

export type ParkedLevel = { readonly provider: string; readonly id: string; readonly thinkingLevel: ThinkingLevel | undefined };

export async function readParkedLevel(sessionFile: string): Promise<ParkedLevel | undefined> {
	const text = await readOptional(parkedFilePath(sessionFile));
	if (text === undefined) return undefined;
	const { request, thinkingLevel } = parkedLevelSchema.parse(JSON.parse(text));
	return { ...request.model, thinkingLevel: Object.values(ThinkingLevel).find((level) => level === thinkingLevel) };
}

const sourceAgentSchema = z.object({ sourceAgent: z.string().optional() });

export async function readReplicaSourceAgent(file: string): Promise<string | undefined> {
	const text = await readOptional(file);
	if (text === undefined) return undefined;
	return sourceAgentSchema.parse(JSON.parse(text)).sourceAgent;
}
