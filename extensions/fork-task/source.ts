import type { AgentSession } from "@oh-my-pi/pi-coding-agent";
import { type AgentRef, AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { ensurePersistedRoster } from "@oh-my-pi/pi-coding-agent/registry/persisted-agents";
import { isLocalAgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session-handle";
import { replicaFilePath } from "../_shared/fork-replica.ts";
import { FORK_AGENT } from "../_shared/orchestrator.ts";
import { type ForkWorkspace, type Inheritance, inheritSourceWorkspace, type Rejected, type WorkspacePlan } from "../_shared/workspace.ts";
import { liveRequest, observedHere, type ParkedRequest, parkedRequest, type SourceRequest } from "./replica.ts";
import { readReplicaFile } from "./replica-file.ts";
import { askSource } from "./source-channel.ts";

export type ForkSource =
	| {
			readonly kind: "caller";
			readonly request: SourceRequest;
			readonly file: string;
			readonly cwd: string;
			readonly sourceAgent: string | undefined;
	  }
	| {
			readonly kind: "agent";
			readonly id: string;
			readonly request: SourceRequest;
			readonly file: string;
			readonly cwd: string;
			readonly sourceAgent: string | undefined;
	  }
	| {
			readonly kind: "parked";
			readonly id: string;
			readonly request: SourceRequest;
			readonly file: string;
			readonly cwd: string;
			readonly sourceAgent: string | undefined;
	  };

type SourceResolution = { readonly kind: "error"; readonly message: string } | ForkSource;

function lookupAgentRef(requested: string): AgentRef | undefined {
	const registry = AgentRegistry.global();
	let ref = registry.get(requested);
	if (ref?.kind === "advisor") ref = undefined;
	if (ref) return ref;
	const lower = requested.toLowerCase();
	return registry.list().find((candidate) => candidate.kind !== "advisor" && candidate.id.toLowerCase() === lower);
}

function refAgentName(ref: AgentRef): string | undefined {
	const persisted = ref.history?.agent?.trim();
	if (persisted) return persisted;
	const display = ref.displayName.trim();
	return display || undefined;
}

async function effectiveAgentName(agentName: string | undefined, sessionFile: string | undefined): Promise<string | undefined> {
	const trimmed = agentName?.trim();
	if (!trimmed) return undefined;
	if (trimmed !== FORK_AGENT) return trimmed;
	if (!sessionFile) return undefined;
	const replica = await readReplicaFile(replicaFilePath(sessionFile)).catch(() => undefined);
	return replica?.sourceAgent;
}

export type SourceAgentResolution =
	| { readonly kind: "ok"; readonly agent: string | undefined }
	| { readonly kind: "error"; readonly message: string };

export async function resolveSourceAgent(
	from: string | undefined,
	callerAgent: string,
	parentFile: string,
): Promise<SourceAgentResolution> {
	const requested = from?.trim();
	if (!requested || requested.toLowerCase() === "self") {
		return { kind: "ok", agent: await effectiveAgentName(callerAgent, parentFile) };
	}
	await ensurePersistedRoster(AgentRegistry.global(), parentFile);
	const ref = lookupAgentRef(requested);
	if (!ref) {
		return { kind: "error", message: `no agent \`${requested}\` is registered; \`from\` takes an id as in \`agent://<id>\`.` };
	}
	if (ref.sessionFile === parentFile) {
		return { kind: "ok", agent: await effectiveAgentName(callerAgent, parentFile) };
	}
	return {
		kind: "ok",
		agent: await effectiveAgentName(refAgentName(ref), ref.sessionFile ?? ref.session?.sessionManager.getSessionFile()),
	};
}

export async function resolveSource(
	from: string | undefined,
	parent: AgentSession,
	parentFile: string,
	callerAgent: string,
): Promise<SourceResolution> {
	const requested = from?.trim();
	const caller = async (): Promise<SourceResolution> => {
		const live = liveRequest(parent);
		if (live.kind === "unavailable") return { kind: "error", message: `cannot replicate your own request: ${live.reason}` };
		await parent.sessionManager.flush();
		return {
			kind: "caller",
			request: live.source,
			file: parentFile,
			cwd: parent.sessionManager.getCwd(),
			sourceAgent: await effectiveAgentName(callerAgent, parentFile),
		};
	};
	if (!requested || requested.toLowerCase() === "self") return caller();
	await ensurePersistedRoster(AgentRegistry.global(), parentFile);
	const ref = lookupAgentRef(requested);
	if (!ref) return { kind: "error", message: `no agent \`${requested}\` is registered; \`from\` takes an id as in \`agent://<id>\`.` };
	if (ref.session === parent || ref.sessionFile === parentFile) return caller();
	const parked = async (id: string, file: string, kept: ParkedRequest): Promise<SourceResolution> => {
		const { cwd, ...request } = kept;
		return {
			kind: "parked",
			id,
			request,
			file,
			cwd,
			sourceAgent: await effectiveAgentName(refAgentName(ref), file),
		};
	};
	const session = ref.session;
	if (!session) {
		const kept = ref.sessionFile ? await parkedRequest(ref.sessionFile) : undefined;
		if (!ref.sessionFile || !kept) {
			return {
				kind: "error",
				message: `agent \`${ref.id}\` is parked and OMP kept no request of it (it parked in an earlier OMP process, or its last request got no response); wake it with \`write agent://${ref.id}\`, then fork it.`,
			};
		}
		return parked(ref.id, ref.sessionFile, kept);
	}
	if (isLocalAgentSession(session) && observedHere(session)) {
		const live = liveRequest(session);
		if (live.kind === "unavailable") return { kind: "error", message: `cannot replicate the source's request: ${live.reason}` };
		await session.sessionManager.ensureOnDisk();
		await session.sessionManager.flush();
		const file = session.sessionManager.getSessionFile();
		if (!file) return { kind: "error", message: `agent \`${ref.id}\` has no persisted transcript to fork.` };
		return {
			kind: "agent",
			id: ref.id,
			request: live.source,
			file,
			cwd: session.sessionManager.getCwd(),
			sourceAgent: await effectiveAgentName(refAgentName(ref), file),
		};
	}
	const file = ref.sessionFile ?? session.sessionManager.getSessionFile();
	if (!file) return { kind: "error", message: `agent \`${ref.id}\` has no persisted transcript to fork.` };
	const shared = await askSource(file);
	if (!shared) {
		const kept = await parkedRequest(file);
		if (kept) return parked(ref.id, file, kept);
		return { kind: "error", message: `agent \`${ref.id}\` runs in another OMP thread that did not answer for it; retry the fork.` };
	}
	if (shared.kind === "unavailable") return { kind: "error", message: `cannot replicate the source's request: ${shared.reason}` };
	const { cwd, ...request } = shared.source;
	return {
		kind: "agent",
		id: ref.id,
		request,
		file,
		cwd,
		sourceAgent: await effectiveAgentName(ref.displayName || ref.history?.agent, file),
	};
}

async function sourceInheritance(source: ForkSource, callerCwd: string): Promise<Inheritance> {
	switch (source.kind) {
		case "caller":
			return {
				kind: "rejected",
				code: "source-not-isolated",
				detail:
					"this fork's source is your own conversation, which has no isolated workspace of its own; name an isolated child agent in `from`.",
			};
		case "agent":
		case "parked": {
			const ref = AgentRegistry.global().get(source.id);
			return inheritSourceWorkspace(
				{
					id: source.id,
					file: source.file,
					cwd: source.cwd,
					running: ref?.status === "running",
					handedBack: ref?.history?.patchPath !== undefined || ref?.history?.branchName !== undefined,
				},
				callerCwd,
			);
		}
		default: {
			const unreachable: never = source;
			return unreachable;
		}
	}
}

export async function placeWorkspace(plan: WorkspacePlan, source: ForkSource, callerCwd: string): Promise<ForkWorkspace | Rejected> {
	switch (plan.kind) {
		case "shared":
		case "isolated":
			return plan;
		case "inherit": {
			const inheritance = await sourceInheritance(source, callerCwd);
			return inheritance.kind === "inherit" ? { kind: "inherited", patch: inheritance.patch } : inheritance;
		}
		default: {
			const unreachable: never = plan;
			return unreachable;
		}
	}
}
