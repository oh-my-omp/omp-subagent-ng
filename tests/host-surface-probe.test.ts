import { describe, expect, test } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { UsageService } from "@oh-my-pi/pi-ai/auth/usage";
import { AgentSession, AuthStorage } from "@oh-my-pi/pi-coding-agent";
import { stopAgentRun } from "@oh-my-pi/pi-coding-agent/async/job-control";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AGENT_KILL_LABEL } from "@oh-my-pi/pi-coding-agent/session/transcript/messages";

type Shape = "function" | "getter" | "missing" | `value:${string}`;

function shapeOf(target: object, member: string): Shape {
	for (let owner: object | null = target; owner !== null; owner = Object.getPrototypeOf(owner)) {
		const descriptor = Object.getOwnPropertyDescriptor(owner, member);
		if (descriptor === undefined) continue;
		if (typeof descriptor.get === "function") return "getter";
		return typeof descriptor.value === "function" ? "function" : `value:${typeof descriptor.value}`;
	}
	return "missing";
}

function assignable(target: object, member: string): boolean {
	return Object.getOwnPropertyDescriptor(target, member)?.writable === true;
}

function shapes(target: object, members: readonly string[]): Record<string, Shape> {
	return Object.fromEntries(members.map((member) => [member, shapeOf(target, member)]));
}

describe("host members this package reaches past the public extension API", () => {
	test("Agent: fork-task wraps streamFn and pins the system prompt; role-chain reads telemetry and provider metadata", () => {
		const agent = new Agent();
		expect(shapes(agent, ["streamFn", "addBeforeModelCallHook", "setSystemPrompt", "metadataForProvider", "state", "telemetry"])).toEqual({
			streamFn: "function",
			addBeforeModelCallHook: "function",
			setSystemPrompt: "function",
			metadataForProvider: "function",
			state: "getter",
			telemetry: "getter",
		});
		expect(assignable(agent, "streamFn")).toBe(true);
	});

	test("AgentSession: fork-task parks the request on dispose and reads the sent system prompt; swarm stops jobs; subagent-usage reads auth usage", () => {
		expect(
			shapes(AgentSession.prototype, [
				"addDisposer",
				"systemPrompt",
				"systemPromptSources",
				"thinkingLevel",
				"asyncJobManager",
				"modelRegistry",
			]),
		).toEqual({
			addDisposer: "function",
			systemPrompt: "getter",
			systemPromptSources: "getter",
			thinkingLevel: "getter",
			asyncJobManager: "getter",
			modelRegistry: "getter",
		});
	});

	test("auth usage: subagent-usage reads history and the provider of each usage channel", () => {
		expect(shapeOf(AuthStorage.prototype, "usage")).toBe("getter");
		expect(shapes(UsageService.prototype, ["history", "providerFor"])).toEqual({ history: "function", providerFor: "function" });
	});

	test("swarm stop: the kill path goes through the host's job control and the global lifecycle and registry", () => {
		expect(typeof stopAgentRun).toBe("function");
		expect(typeof AGENT_KILL_LABEL).toBe("string");
		expect(shapeOf(AgentLifecycleManager, "global")).toBe("function");
		expect(shapeOf(AgentRegistry, "global")).toBe("function");
	});

	test("a member the host renamed, turned read-only or dropped is reported, not passed", () => {
		class Renamed {
			readonly streamFn = () => undefined;
			get state() {
				return {};
			}
		}
		const sealed = Object.freeze(new Renamed());
		expect(shapes(sealed, ["streamFn", "state", "setSystemPrompt"])).toEqual({
			streamFn: "function",
			state: "getter",
			setSystemPrompt: "missing",
		});
		expect(assignable(sealed, "streamFn")).toBe(false);
	});
});
