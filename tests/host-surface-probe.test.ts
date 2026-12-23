import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { serviceTierFamily } from "@oh-my-pi/pi-ai";
import { AgentSession } from "@oh-my-pi/pi-coding-agent";
import * as jobControl from "@oh-my-pi/pi-coding-agent/async/job-control";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { cfgProvidersCacheRetention } from "@oh-my-pi/pi-coding-agent/session/settings";
import * as transcriptMessages from "@oh-my-pi/pi-coding-agent/session/transcript/messages";
import { describeProbeGaps, type MemberKind, probeMembers } from "../omomp-shared/host-probe.ts";

function expectNoGaps(owner: string, target: object, expected: Readonly<Record<string, MemberKind>>): void {
	expect(describeProbeGaps(owner, probeMembers(target, expected))).toBe("");
}

function findDescriptor(target: object, member: string): PropertyDescriptor | undefined {
	for (let owner: object | null = target; owner !== null; owner = Object.getPrototypeOf(owner)) {
		const descriptor = Object.getOwnPropertyDescriptor(owner, member);
		if (descriptor !== undefined) return descriptor;
	}
	return undefined;
}

function missingAccessors(target: object, members: readonly string[]): string[] {
	return members.filter((member) => typeof findDescriptor(target, member)?.get !== "function");
}

function missingSetters(target: object, members: readonly string[]): string[] {
	return members.filter((member) => typeof findDescriptor(target, member)?.set !== "function");
}

function isOverridable(target: object, member: string): boolean {
	const descriptor = findDescriptor(target, member);
	if (descriptor === undefined) return false;
	return descriptor.writable === true || typeof descriptor.set === "function";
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
		expect(missingSetters(agent, ["promptCacheKey"])).toEqual([]);
		expect(isOverridable(agent, "streamFn")).toBe(true);
		expect(isOverridable(agent, "buildSideRequestContext")).toBe(true);
	});

	test("AgentSession: fork-task parks the request on dispose, wraps convertMessagesToLlm, aligns thinking/tier, and reads the sent system prompt; swarm stops jobs; subagent-usage reads auth usage", () => {
		expectNoGaps("AgentSession.prototype", AgentSession.prototype, {
			addDisposer: "function",
			convertMessagesToLlm: "function",
			setThinkingLevel: "function",
			effectiveServiceTier: "function",
			setServiceTierFamily: "function",
		});
		expect(isOverridable(AgentSession.prototype, "convertMessagesToLlm")).toBe(true);
		expectNoGaps("cfgProvidersCacheRetention", cfgProvidersCacheRetention, { get: "function", override: "function" });
		expectNoGaps("pi-ai", { serviceTierFamily }, { serviceTierFamily: "function" });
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
			get promptCacheKey() {
				return "readonly";
			}
		}
		Object.defineProperty(Renamed.prototype, "locked", { value: () => {}, writable: false, configurable: false });
		const sealed = Object.freeze(new Renamed());
		const gaps = probeMembers(sealed, { streamFn: "function", state: "object", setSystemPrompt: "function" });
		expect(describeProbeGaps("Agent", gaps)).toBe(
			["Agent.streamFn: expected function, found string", "Agent.setSystemPrompt: expected function, found undefined"].join("\n"),
		);
		expect(missingAccessors(sealed, ["state", "telemetry"])).toEqual(["telemetry"]);
		expect(missingSetters(sealed, ["promptCacheKey"])).toEqual(["promptCacheKey"]);
		expect(isOverridable(sealed, "streamFn")).toBe(false);
		expect(isOverridable(sealed, "locked")).toBe(false);
	});
});
