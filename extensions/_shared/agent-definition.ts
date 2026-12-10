import { readFile } from "node:fs/promises";
import * as os from "node:os";
import type { AgentDefinition, AgentSession } from "@oh-my-pi/pi-coding-agent";
import { discoverAgents, getAgent } from "@oh-my-pi/pi-coding-agent/task/discovery";
import { parseFrontmatter } from "@oh-my-pi/pi-utils";

type Frontmatter = Readonly<Record<string, unknown>>;

type Declared = { readonly definition: AgentDefinition; readonly frontmatter: Frontmatter };

export async function frontmatterOf(definition: AgentDefinition): Promise<Frontmatter | undefined> {
	const filePath = definition.filePath;
	if (filePath === undefined) return undefined;
	try {
		return parseFrontmatter(await readFile(filePath, "utf8"), { source: filePath, level: "fatal" }).frontmatter;
	} catch {
		return undefined;
	}
}

async function declared(session: AgentSession | undefined, cwd: string, agentName: string): Promise<Declared | undefined> {
	try {
		const { agents } = await discoverAgents(cwd, os.homedir(), session?.effectiveExtensionRoots);
		const definition = getAgent([...agents, ...(session?.getSessionAgents() ?? [])], agentName);
		if (definition === undefined) return undefined;
		const frontmatter = await frontmatterOf(definition);
		return frontmatter === undefined ? undefined : { definition, frontmatter };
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
