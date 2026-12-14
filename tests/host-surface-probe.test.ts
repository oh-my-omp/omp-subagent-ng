import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { AgentSession, AuthStorage } from "@oh-my-pi/pi-coding-agent";
import * as jobControl from "@oh-my-pi/pi-coding-agent/async/job-control";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { cfgProvidersCacheRetention } from "@oh-my-pi/pi-coding-agent/session/settings";
import * as transcriptMessages from "@oh-my-pi/pi-coding-agent/session/transcript/messages";
import { describeProbeGaps, type MemberKind, probeMembers } from "../omomp-shared/host-probe.ts";

function expectNoGaps(owner: string, target: object, expected: Readonly<Record<string, MemberKind>>): void {
	expect(describeProbeGaps(owner, probeMembers(target, expected))).toBe("");
}

function missingAccessors(target: object, members: readonly string[]): string[] {
	return members.filter((member) => {
		for (let owner: object | null = target; owner !== null; owner = Object.getPrototypeOf(owner)) {
			const descriptor = Object.getOwnPropertyDescriptor(owner, member);
			if (descriptor !== undefined) return typeof descriptor.get !== "function";
		}
		return true;
	});
}

describe("host members this package reaches past the public extension API", () => {
	test("Agent: fork-task wraps streamFn and buildSideRequestContext and pins the system prompt; role-chain reads telemetry and provider metadata", () => {
		const agent = new Agent();
		expectNoGaps("Agent", agent, {
			streamFn: "function",
			buildSideRequestContext: "function",
			addBeforeModelCallHook: "function",
			setSystemPrompt: "function",
			metadataForProvider: "function",
			state: "object",
		});
		expect(missingAccessors(agent, ["state", "telemetry", "promptCacheKey"])).toEqual([]);
		expect(Object.getOwnPropertyDescriptor(agent, "streamFn")?.writable).toBe(true);
	});

	test("AgentSession: fork-task parks the request on dispose, wraps convertMessagesToLlm, and reads the sent system prompt; swarm stops jobs; subagent-usage reads auth usage", () => {
		expectNoGaps("AgentSession.prototype", AgentSession.prototype, {
			addDisposer: "function",
			convertMessagesToLlm: "function",
		});
		expectNoGaps("cfgProvidersCacheRetention", cfgProvidersCacheRetention, { get: "function", override: "function" });
		expect(
			missingAccessors(AgentSession.prototype, [
				"systemPrompt",
				"systemPromptSources",
				"thinkingLevel",
				"asyncJobManager",
				"modelRegistry",
			]),
		).toEqual([]);
	});

	test("auth usage: subagent-usage reads history and the provider of each usage channel from a real auth storage", async () => {
		const dir = await mkdtemp(join(tmpdir(), "osm-host-probe-"));
		const storage = await AuthStorage.create(join(dir, "agent.db"));
		try {
			expectNoGaps("AuthStorage", storage, { usage: "object" });
			expectNoGaps("AuthStorage.usage", storage.usage, { history: "function", providerFor: "function" });
		} finally {
			storage.close();
			await rm(dir, { recursive: true, force: true });
		}
	});

	test("swarm stop: the kill path goes through the host's job control and the global lifecycle and registry", () => {
		expectNoGaps("async/job-control", jobControl, { stopAgentRun: "function" });
		expectNoGaps("session/transcript/messages", transcriptMessages, { AGENT_KILL_LABEL: "string" });
		expectNoGaps("AgentLifecycleManager", AgentLifecycleManager, { global: "function" });
		expectNoGaps("AgentRegistry", AgentRegistry, { global: "function" });
	});

	test("a member the host renamed, retyped, turned read-only or dropped is reported, not passed", () => {
		class Renamed {
			readonly streamFn = "not a function";
			get state() {
				return {};
			}
		}
		const sealed = Object.freeze(new Renamed());
		const gaps = probeMembers(sealed, { streamFn: "function", state: "object", setSystemPrompt: "function" });
		expect(describeProbeGaps("Agent", gaps)).toBe(
			["Agent.streamFn: expected function, found string", "Agent.setSystemPrompt: expected function, found undefined"].join("\n"),
		);
		expect(missingAccessors(sealed, ["state", "telemetry"])).toEqual(["telemetry"]);
		expect(Object.getOwnPropertyDescriptor(sealed, "streamFn")?.writable).toBe(false);
	});
});
