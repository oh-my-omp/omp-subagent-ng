import type { AgentSession } from "@oh-my-pi/pi-coding-agent";
import { stopAgentRun } from "@oh-my-pi/pi-coding-agent/async/job-control";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import type { AgentRegistryApi } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AGENT_KILL_LABEL } from "@oh-my-pi/pi-coding-agent/session/transcript/messages";
import type { CancelOutcome } from "@oh-my-pi/pi-coding-agent/tools/details/wait";
import type { Brief } from "./brief.ts";

export function stopOrchestrator(
	parent: Pick<AgentSession, "asyncJobManager">,
	id: string,
	briefs: Map<string, Brief> | undefined,
	registry: AgentRegistryApi,
): Promise<CancelOutcome> {
	briefs?.delete(id);
	return stopAgentRun(
		{ agentRegistry: registry, agentLifecycle: () => AgentLifecycleManager.global() },
		parent.asyncJobManager,
		id,
		AGENT_KILL_LABEL,
	);
}
