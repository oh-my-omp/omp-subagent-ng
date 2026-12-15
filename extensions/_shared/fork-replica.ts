import * as path from "node:path";
import { z } from "@oh-my-pi/omptype/zod";
import { readOptional, sessionArtifactsDir } from "./session-files.ts";

export function replicaFilePath(childFile: string): string {
	return path.join(sessionArtifactsDir(childFile), "fork-task.replica.json");
}

const sourceAgentSchema = z.object({ sourceAgent: z.string().optional() });

export async function readReplicaSourceAgent(file: string): Promise<string | undefined> {
	const text = await readOptional(file);
	if (text === undefined) return undefined;
	return sourceAgentSchema.parse(JSON.parse(text)).sourceAgent;
}
