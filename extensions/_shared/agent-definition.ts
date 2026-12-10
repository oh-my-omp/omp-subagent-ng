import { readFile } from "node:fs/promises";
import * as os from "node:os";
import type { AgentDefinition, AgentSession } from "@oh-my-pi/pi-coding-agent";
import { discoverAgents, getAgent } from "@oh-my-pi/pi-coding-agent/task/discovery";
import { parseFrontmatter } from "@oh-my-pi/pi-utils";

type Declared = { readonly definition: AgentDefinition; readonly frontmatter: Readonly<Record<string, unknown>> };

async function declared(session: AgentSession | undefined, cwd: string, agentName: string): Promise<Declared | undefined> {
	try {
		const { agents } = await discoverAgents(cwd, os.homedir(), session?.effectiveExtensionRoots);
		const definition = getAgent([...agents, ...(session?.getSessionAgents() ?? [])], agentName);
		const filePath = definition?.filePath;
		if (definition === undefined || filePath === undefined) return undefined;
		const { frontmatter } = parseFrontmatter(await readFile(filePath, "utf8"), { source: filePath, level: "fatal" });
		return { definition, frontmatter };
	} catch {
		return undefined;
	}
}

export async function declaresFlag(session: AgentSession | undefined, cwd: string, agentName: string, key: string): Promise<boolean> {
	return (await declared(session, cwd, agentName))?.frontmatter[key] === true;
}

export async function strictToolsOf(
	session: AgentSession | undefined,
	cwd: string,
	agentName: string,
): Promise<readonly string[] | undefined> {
	const found = await declared(session, cwd, agentName);
	return found?.frontmatter.strictTools === true ? (found.definition.tools ?? []) : undefined;
}
