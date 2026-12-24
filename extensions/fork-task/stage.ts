import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { type AgentSession, createAgentSession, type ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { USER_TODO_EDIT_CUSTOM_TYPE } from "@oh-my-pi/pi-coding-agent/tools/todo";
import { holdsSentHead } from "../../omomp-shared/request-head.ts";
import { hasErrorCode } from "../_shared/errors.ts";
import type { ForkWorkspace } from "../_shared/workspace.ts";
import { forkNotice } from "./notice.ts";
import type { ForkNotice, Replica } from "./replica.ts";
import type { ForkSource } from "./source.ts";
import { deriveFromBaseline, type ForkBaseline, finalizeStaging } from "./staging.ts";

export type PendingFork = {
	readonly name: string;
	readonly artifactsDir: string;
	readonly staging: string;
	readonly replica: Replica;
	readonly model: string | string[] | undefined;
};

export type StagedFork = {
	readonly staging: string;
	readonly notice: ForkNotice;
	readonly shakeSummary?: string;
};

export type PreparedBaseline = {
	readonly dir: string;
	readonly baseline: ForkBaseline;
};

export function allocatedFrom(id: string, name: string): boolean {
	return (/^\d+$/.test(name) ? [name, `Agent${name}`] : [name]).some((base) => {
		if (id === base) return true;
		const suffix = id.startsWith(`${base}-`) ? id.slice(base.length + 1) : "";
		return /^[1-9]\d*$/.test(suffix);
	});
}

export function claimsName(pending: readonly Pick<PendingFork, "artifactsDir" | "name">[], artifactsDir: string, name: string): boolean {
	const lower = name.toLowerCase();
	return pending.some(
		(entry) =>
			entry.artifactsDir === artifactsDir &&
			(allocatedFrom(entry.name.toLowerCase(), lower) || allocatedFrom(lower, entry.name.toLowerCase())),
	);
}

export async function moveFile(from: string, to: string): Promise<void> {
	try {
		await fs.rename(from, to);
	} catch (error) {
		if (!hasErrorCode(error, "EXDEV")) throw error;
		await fs.copyFile(from, to, fs.constants.COPYFILE_EXCL);
		await fs.rm(from, { force: true });
	}
}

function lastResponse(manager: SessionManager): number | undefined {
	const branch = manager.getBranchView();
	for (let index = branch.length - 1; index >= 0; index--) {
		const entry = branch[index];
		if (entry?.type === "message" && entry.message.role === "assistant") return entry.message.timestamp;
	}
	return undefined;
}

function assertParkedResponse(source: ForkSource, manager: SessionManager): void {
	if (source.kind === "parked" && lastResponse(manager) !== source.request.response) {
		throw new Error(
			`agent \`${source.id}\`'s transcript has moved past the request it kept at park, or is still being written while it parks; retry the fork.`,
		);
	}
}

function assertSentHead(source: ForkSource, manager: SessionManager): void {
	if (holdsSentHead(manager)) return;
	const owner = source.kind === "caller" ? "this session" : `agent \`${source.id}\``;
	throw new Error(
		`${owner}'s transcript holds no record of the system prompt and tools its requests were sent with; retry the fork after its next model response.`,
	);
}

async function removeStagingDir(stagingDir: string): Promise<void> {
	await fs.rm(stagingDir, { recursive: true, force: true });
	await fs.rmdir(path.dirname(stagingDir)).catch((error: unknown) => {
		if (hasErrorCode(error, "ENOTEMPTY", "ENOENT")) return;
		throw error;
	});
}

export async function prepareForkBaseline(parent: AgentSession, artifactsDir: string, source: ForkSource): Promise<PreparedBaseline> {
	const parentCwd = parent.sessionManager.getCwd();
	const baselineDir = path.join(artifactsDir, ".fork-task-staging", `baseline-${randomUUID()}`);
	const baselineFile = path.join(baselineDir, "fork.jsonl");
	await fs.mkdir(baselineDir, { recursive: true });
	try {
		const manager = await SessionManager.forkFrom(source.file, parentCwd, baselineDir, undefined, {
			copyArtifacts: false,
			suppressBreadcrumb: true,
			sessionFile: baselineFile,
			resetInheritedCost: true,
			repairInterruptedTail: true,
		});
		let usedIds: ReadonlySet<string>;
		let rawLeafId: string | null;
		try {
			assertParkedResponse(source, manager);
			assertSentHead(source, manager);
			usedIds = new Set(manager.getEntries().map((entry) => entry.id));
			rawLeafId = manager.getLeafId();
		} finally {
			await manager.close();
		}
		const finalized = await finalizeStaging(baselineFile, {
			cwd: parentCwd,
			isolated: false,
			preShakeIds: undefined,
			leafId: rawLeafId,
		});
		return { dir: baselineDir, baseline: { ...finalized, usedIds } };
	} catch (error) {
		await removeStagingDir(baselineDir).catch(() => {});
		throw error;
	}
}

export async function stageForkFromBaseline(
	parent: AgentSession,
	artifactsDir: string,
	source: ForkSource,
	baseline: ForkBaseline,
	workspace: ForkWorkspace,
): Promise<StagedFork> {
	const parentCwd = parent.sessionManager.getCwd();
	const stagingDir = path.join(artifactsDir, ".fork-task-staging", randomUUID());
	const staging = path.join(stagingDir, "fork.jsonl");
	try {
		const derived = await deriveFromBaseline(baseline, staging, {
			cwd: parentCwd,
			isolated: workspace.kind !== "shared",
			noticeContent: forkNotice(source, parentCwd, workspace),
			noticeTimestamp: Date.now(),
		});
		return { staging: derived.staging, notice: derived.notice };
	} catch (error) {
		await removeStagingDir(stagingDir).catch(() => {});
		throw error;
	}
}

export async function discardBaseline(prepared: PreparedBaseline): Promise<void> {
	await removeStagingDir(prepared.dir);
}

export async function stageFork(
	ctx: ExtensionContext,
	parent: AgentSession,
	artifactsDir: string,
	source: ForkSource,
	options: { readonly shake: boolean; readonly workspace: ForkWorkspace },
): Promise<StagedFork> {
	const parentCwd = parent.sessionManager.getCwd();
	const stagingDir = path.join(artifactsDir, ".fork-task-staging", randomUUID());
	const staging = path.join(stagingDir, "fork.jsonl");
	await fs.mkdir(stagingDir, { recursive: true });
	try {
		const manager = await SessionManager.forkFrom(source.file, parentCwd, stagingDir, undefined, {
			copyArtifacts: false,
			suppressBreadcrumb: true,
			sessionFile: staging,
			resetInheritedCost: true,
			repairInterruptedTail: true,
		});
		let shakeSummary: string | undefined;
		let preShakeIds: ReadonlySet<string> | undefined;
		let notice: ForkNotice;
		try {
			assertParkedResponse(source, manager);
			assertSentHead(source, manager);
			manager.appendCustomEntry(USER_TODO_EDIT_CUSTOM_TYPE, { phases: [] });
			const timestamp = Date.now();
			const entryId = manager.appendMessage({
				role: "developer",
				content: forkNotice(source, parentCwd, options.workspace),
				attribution: "agent",
				timestamp,
			});
			notice = { entryId, timestamp };
			await manager.flush();
			if (options.shake) {
				preShakeIds = new Set(manager.getEntries().map((entry) => entry.id));
				const parentArtifacts = parent.sessionManager.getArtifactManager();
				if (parentArtifacts) manager.adoptArtifactManager(parentArtifacts);
				const { session: shaker } = await createAgentSession({
					cwd: parentCwd,
					sessionManager: manager,
					model: parent.model ?? ctx.model,
					modelRegistry: ctx.modelRegistry,
					toolNames: [],
					restrictToolNames: true,
					enableMCP: false,
					enableLsp: false,
					disableExtensionDiscovery: true,
					systemPrompt: [],
					hasUI: false,
					taskDepth: 1,
					agentRegistry: new AgentRegistry(),
					agentId: `fork-shake-${path.basename(stagingDir)}`,
				});
				try {
					const result = await shaker.shake("elide");
					shakeSummary = `shake freed ~${result.tokensFreed} tokens (${result.toolResultsDropped} tool results, ${result.blocksDropped} blocks)`;
				} finally {
					await shaker.dispose();
				}
			}
		} finally {
			await manager.close();
		}
		await finalizeStaging(staging, { cwd: parentCwd, isolated: options.workspace.kind !== "shared", preShakeIds });
		return { staging, notice, shakeSummary };
	} catch (error) {
		await removeStagingDir(stagingDir).catch(() => {});
		throw error;
	}
}

export async function discardPending(pending: PendingFork[], entry: PendingFork): Promise<void> {
	const index = pending.indexOf(entry);
	if (index !== -1) pending.splice(index, 1);
	await removeStagingDir(path.dirname(entry.staging));
}
