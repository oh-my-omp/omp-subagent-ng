import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { type AgentTool, ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent";
import { installUserPromptInject } from "../extensions/user-prompt-inject/index.ts";
import { type CapturedRequest, type ForkHost, forkHost, type Reply, type WireRequest } from "./fork-task-host.ts";
import { sideRequestViolations } from "./fork-task-oracle.ts";

const FORK_CALL = "toolu_fork_01";

const parentExtraTool: AgentTool = {
	name: "subagent_swarm",
	label: "Swarm",
	description: "Parent-only swarm orchestrator tool with substantial schema text for cache testing",
	parameters: {
		type: "object",
		properties: {
			goal: { type: "string", description: "Objective for the swarm" },
		},
	},
	execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
};

const standbyGoalTool: AgentTool = {
	name: "goal",
	label: "Goal",
	description: "Deferred standby goal tool",
	parameters: { type: "object", properties: {} },
	execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
};

const childYieldTool: AgentTool = {
	name: "yield",
	label: "Yield",
	description: "Child-only yield tool",
	parameters: { type: "object", properties: { report: { type: "string" } } },
	execute: async () => ({ content: [{ type: "text", text: "yielded" }], details: {} }),
};

const childTodoTool: AgentTool = {
	name: "todo",
	label: "Todo",
	description: "Child dynamic todo tool that toggles between turns",
	parameters: { type: "object", properties: { ops: { type: "array" } } },
	execute: async () => ({ content: [{ type: "text", text: "todo ok" }], details: {} }),
};

const hosts: ForkHost[] = [];

afterEach(async () => {
	for (const host of hosts.splice(0)) await host.close();
});

function capturedAt(host: ForkHost, index: number): CapturedRequest {
	const entry = host.provider.captured[index];
	if (!entry) throw new Error(`expected captured request #${index}, only saw ${host.provider.captured.length}`);
	return entry;
}

function anthropicCaptured(entry: CapturedRequest): Extract<CapturedRequest, { readonly api: "anthropic-messages" }> {
	if (entry.api !== "anthropic-messages") throw new Error(`expected anthropic-messages, got ${entry.api}`);
	return entry;
}

function responsesCaptured(entry: CapturedRequest): Extract<CapturedRequest, { readonly api: "openai-responses" }> {
	if (entry.api !== "openai-responses") throw new Error(`expected openai-responses, got ${entry.api}`);
	return entry;
}

function lastAnthropicCompactionSignature(entries: readonly unknown[]): string | undefined {
	for (let index = entries.length - 1; index >= 0; index--) {
		const item = entries[index];
		if (item === null || typeof item !== "object" || !("type" in item) || item.type !== "compaction") continue;
		const preserveData =
			"preserveData" in item && item.preserveData !== null && typeof item.preserveData === "object" ? item.preserveData : undefined;
		const payload =
			preserveData &&
			"anthropicCompaction" in preserveData &&
			preserveData.anthropicCompaction !== null &&
			typeof preserveData.anthropicCompaction === "object"
				? preserveData.anthropicCompaction
				: undefined;
		if (payload && "signature" in payload && typeof payload.signature === "string") return payload.signature;
	}
	return undefined;
}

function cloneCaptured<T extends CapturedRequest>(entry: T): T {
	return structuredClone(entry);
}

const DEFAULT_ANTHROPIC_SETTINGS = {
	"compaction.methodOrder": ["remote"],
	"compaction.keepRecentTokens": 1,
	"compaction.reserveTokens": 4096,
} as const;

describe("sideRequestViolations oracle anti-examples", () => {
	test("tampering each cache-key field on Anthropic and OpenAI Responses requests is reported at its exact location", async () => {
		let compactSeq = 0;
		const host = await forkHost(
			(request: WireRequest, captured: CapturedRequest): Reply => {
				if (captured.api === "anthropic-messages" && captured.body.compaction?.type === "summarize") {
					compactSeq += 1;
					return { kind: "compaction", content: `Oracle summary ${compactSeq}`, signature: `sig_oracle_${compactSeq}` };
				}
				const last = JSON.stringify(request.messages.at(-1) ?? "");
				if (last.includes("FORK-NOW")) {
					return {
						kind: "call",
						id: FORK_CALL,
						name: "fork_task",
						input: { context: "oracle", tasks: [{ name: "Alpha", task: "do work", workspace: "shared" }] },
					};
				}
				return { kind: "text", text: `reply:${host.provider.captured.length}` };
			},
			{ api: "anthropic-messages", defaultSettings: DEFAULT_ANTHROPIC_SETTINGS },
		);
		hosts.push(host);

		const parentShaping: ExtensionFactory = (pi) => {
			pi.on("before_agent_start", () => ({ systemPrompt: ["ORACLE-PARENT-SYSTEM"] }));
		};
		const parent = await host.parent({
			extensions: [parentShaping],
			tools: [parentExtraTool],
			standbyTools: [standbyGoalTool],
			settingsOverrides: { "providers.cacheRetention": "long" },
			thinkingLevel: ThinkingLevel.High,
			serviceTier: "priority",
		});
		await parent.session.prompt("TURN-ONE");
		await parent.session.prompt("FORK-NOW");

		const child = await host.child("Alpha", {
			tools: [childYieldTool],
			settingsOverrides: { "providers.cacheRetention": "short" },
			thinkingLevel: ThinkingLevel.High,
		});
		await child.session.prompt("CHILD-1");
		await child.session.prompt("CHILD-2");
		const live = anthropicCaptured(capturedAt(host, host.provider.captured.length - 1));

		const compactAt = host.provider.captured.length;
		await child.session.compact();
		const compact = anthropicCaptured(capturedAt(host, compactAt));
		expect(sideRequestViolations(live, compact, "compaction-prefix")).toEqual([]);

		const btwAt = host.provider.captured.length;
		await child.session.runEphemeralTurn({ promptText: "status check" });
		const liveBeforeBtw = anthropicCaptured(capturedAt(host, btwAt - 1));
		const btw = anthropicCaptured(capturedAt(host, btwAt));
		expect(btw.body.compaction).toBeUndefined();
		expect(liveBeforeBtw.body.compaction?.type).toBe("summarize");

		const syntheticSide = cloneCaptured(live);
		syntheticSide.body.messages = [
			...syntheticSide.body.messages,
			{ role: "assistant", content: "ack" },
			{ role: "user", content: "side" },
		];
		expect(sideRequestViolations(live, syntheticSide, "side-extend")).toEqual([]);

		const wrongModel = cloneCaptured(compact);
		wrongModel.body.model = "other-model";
		expect(sideRequestViolations(live, wrongModel, "compaction-prefix").map((v) => v.at)).toEqual(["model"]);

		const wrongSystem = cloneCaptured(compact);
		wrongSystem.body.system = [{ type: "text", text: "TAMPERED-SYSTEM", cache_control: { type: "ephemeral", ttl: "1h" } }];
		expect(sideRequestViolations(live, wrongSystem, "compaction-prefix").map((v) => v.at)).toEqual(["system"]);

		const droppedGoal = cloneCaptured(compact);
		droppedGoal.body.tools = (droppedGoal.body.tools ?? []).filter((tool) => !JSON.stringify(tool).includes('"_goal"'));
		expect(sideRequestViolations(live, droppedGoal, "compaction-prefix").map((v) => v.at)).toEqual(["tools"]);

		const downgradedMsgTtl = cloneCaptured(compact);
		for (const msg of downgradedMsgTtl.body.messages) {
			if (msg !== null && typeof msg === "object" && "content" in msg && Array.isArray(msg.content)) {
				for (const part of msg.content) {
					if (
						part !== null &&
						typeof part === "object" &&
						"cache_control" in part &&
						part.cache_control &&
						typeof part.cache_control === "object"
					) {
						delete (part.cache_control as Record<string, unknown>).ttl;
					}
				}
			}
		}
		expect(sideRequestViolations(live, downgradedMsgTtl, "compaction-prefix").map((v) => v.at)).toEqual(["cacheTtls"]);

		const missingBeta = cloneCaptured(compact);
		(missingBeta.headers as Record<string, string>)["anthropic-beta"] = "compact-2026-01-12";
		expect(sideRequestViolations(live, missingBeta, "compaction-prefix").map((v) => v.at)).toEqual(["headers.anthropic-beta"]);

		const wrongThinking = cloneCaptured(compact);
		wrongThinking.body.thinking = undefined;
		expect(sideRequestViolations(live, wrongThinking, "compaction-prefix").map((v) => v.at)).toEqual(["thinking"]);

		const wrongEffort = cloneCaptured(compact);
		wrongEffort.body.output_config = { effort: "low" };
		expect(sideRequestViolations(live, wrongEffort, "compaction-prefix").map((v) => v.at)).toEqual(["output_config"]);

		const wrongTier = cloneCaptured(syntheticSide);
		wrongTier.body.service_tier = "standard";
		expect(sideRequestViolations(live, wrongTier, "side-extend").map((v) => v.at)).toEqual(["service_tier"]);

		const rewrittenMsg = cloneCaptured(compact);
		rewrittenMsg.body.messages[0] = { role: "user", content: "TAMPERED-MSG-0" };
		expect(sideRequestViolations(live, rewrittenMsg, "compaction-prefix").map((v) => v.at)).toEqual(["messages[0]"]);

		const emptyCompact = cloneCaptured(compact);
		emptyCompact.body.messages = [];
		expect(sideRequestViolations(live, emptyCompact, "compaction-prefix").map((v) => v.at)).toContain("messages.length");

		const overflowCompact = cloneCaptured(compact);
		overflowCompact.body.messages = [...live.body.messages, { role: "user", content: "extra" }];
		expect(sideRequestViolations(live, overflowCompact, "compaction-prefix").map((v) => v.at)).toEqual(["messages.length"]);

		const truncatedSide = cloneCaptured(live);
		expect(sideRequestViolations(live, truncatedSide, "side-extend").map((v) => v.at)).toEqual(["messages.length"]);

		const responsesLive: CapturedRequest = {
			api: "openai-responses",
			path: "/v1/responses",
			headers: {},
			body: {
				model: "m",
				instructions: "SYS",
				prompt_cache_key: "key-1",
				input: [
					{ role: "user", content: "u1" },
					{ role: "assistant", content: "a1" },
				],
			},
		};
		const responsesCompact: CapturedRequest = {
			api: "openai-responses",
			path: "/v1/responses/compact",
			headers: {},
			body: {
				model: "m",
				instructions: "SYS-DRIFT",
				prompt_cache_key: "key-2",
				input: [{ role: "user", content: "u1-tampered" }],
			},
		};
		expect(sideRequestViolations(responsesLive, responsesCompact, "compaction-prefix").map((v) => v.at)).toEqual([
			"instructions",
			"prompt_cache_key",
			"input[0]",
		]);
	});
});

describe("fork_task compaction and side-request alignment traces", () => {
	test("1st and 2nd Anthropic compaction:remote persist and replay signed blocks and stay byte-aligned across tool toggling", async () => {
		let compactSeq = 0;
		const host = await forkHost(
			(request, captured) => {
				if (captured.api === "anthropic-messages" && captured.body.compaction?.type === "summarize") {
					compactSeq += 1;
					return { kind: "compaction", content: `Compacted summary #${compactSeq}`, signature: `sig_compact_${compactSeq}` };
				}
				if (JSON.stringify(request.messages.at(-1) ?? "").includes("FORK-NOW")) {
					return {
						kind: "call",
						id: FORK_CALL,
						name: "fork_task",
						input: { context: "compact alignment", tasks: [{ name: "Alpha", task: "do work", workspace: "shared" }] },
					};
				}
				return { kind: "text", text: `reply:${host.provider.captured.length}` };
			},
			{ api: "anthropic-messages", defaultSettings: DEFAULT_ANTHROPIC_SETTINGS },
		);
		hosts.push(host);

		const parentShaping: ExtensionFactory = (pi) => {
			pi.on("before_agent_start", () => ({ systemPrompt: ["PARENT-STATIC-SYSTEM-PROMPT"] }));
			pi.on("context", (event) => ({
				messages: [{ role: "developer", content: [{ type: "text", text: "PARENT-PREPENDED-CONTEXT" }], timestamp: 1 }, ...event.messages],
			}));
		};
		const childContextInject: ExtensionFactory = (pi) => {
			pi.on("before_agent_start", () => ({ systemPrompt: ["CHILD-UNREPLICATED-SYSTEM-PROMPT"] }));
			pi.on("context", (event) => ({
				messages: [
					{ role: "developer", content: [{ type: "text", text: "CHILD-EXTRA-INJECT-1" }], timestamp: 2 },
					{ role: "developer", content: [{ type: "text", text: "CHILD-EXTRA-INJECT-2" }], timestamp: 3 },
					...event.messages,
				],
			}));
		};

		const parent = await host.parent({
			extensions: [parentShaping],
			tools: [parentExtraTool],
			standbyTools: [standbyGoalTool],
			settingsOverrides: { "providers.cacheRetention": "long" },
			thinkingLevel: ThinkingLevel.High,
		});
		await parent.session.prompt("TURN-ONE");
		await parent.session.prompt("FORK-NOW");

		const child = await host.child("Alpha", {
			extensions: [childContextInject],
			tools: [childYieldTool, childTodoTool],
			settingsOverrides: { "providers.cacheRetention": "short" },
			thinkingLevel: ThinkingLevel.High,
		});
		await child.session.prompt("CHILD-TURN-1");
		await child.session.prompt("CHILD-TURN-2");
		await child.session.prompt("CHILD-TURN-3");

		const live1 = anthropicCaptured(capturedAt(host, host.provider.captured.length - 1));
		expect(live1.body.compaction).toBeUndefined();

		const compact1Index = host.provider.captured.length;
		await child.session.compact();
		const compact1 = anthropicCaptured(capturedAt(host, compact1Index));
		expect(compact1.body.compaction?.type).toBe("summarize");
		expect(sideRequestViolations(live1, compact1, "compaction-prefix")).toEqual([]);
		expect(JSON.stringify(compact1.body.tools)).toContain('"_goal"');
		expect(JSON.stringify(compact1.body.messages[0])).toContain("PARENT-PREPENDED-CONTEXT");
		expect(JSON.stringify(compact1.body.messages)).not.toContain("CHILD-EXTRA-INJECT");
		expect(lastAnthropicCompactionSignature(child.sessionManager.getBranch())).toBe("sig_compact_1");

		await child.session.setActiveToolsByName(["yield"]);
		const afterCompact1Index = host.provider.captured.length;
		await child.session.prompt("CHILD-AFTER-COMPACT-1");
		const replayed = anthropicCaptured(capturedAt(host, afterCompact1Index));
		expect(JSON.stringify(replayed.body.messages)).toContain('"type":"compaction"');
		expect(JSON.stringify(replayed.body.messages)).toContain('"signature":"sig_compact_1"');

		await child.session.prompt("CHILD-AFTER-COMPACT-2");
		await child.session.prompt("CHILD-AFTER-COMPACT-3");

		const live2 = anthropicCaptured(capturedAt(host, host.provider.captured.length - 1));
		expect(live2.body.compaction).toBeUndefined();

		const compact2Index = host.provider.captured.length;
		await child.session.compact();
		const compact2 = anthropicCaptured(capturedAt(host, compact2Index));
		expect(compact2.body.compaction?.type).toBe("summarize");
		expect(sideRequestViolations(live2, compact2, "compaction-prefix")).toEqual([]);
		expect(lastAnthropicCompactionSignature(child.sessionManager.getBranch())).toBe("sig_compact_2");
		expect(host.errors).toEqual([]);
	});

	test("1st Anthropic compaction:remote aligns when the cut falls inside inherited parent history before forkNotice", async () => {
		const host = await forkHost(
			(request, captured) => {
				if (captured.api === "anthropic-messages" && captured.body.compaction?.type === "summarize") {
					return { kind: "compaction", content: "Early cut summary", signature: "sig_early_1" };
				}
				if (JSON.stringify(request.messages.at(-1) ?? "").includes("FORK-NOW")) {
					return {
						kind: "call",
						id: FORK_CALL,
						name: "fork_task",
						input: { context: "early cut", tasks: [{ name: "Early", task: "tiny task", workspace: "shared" }] },
					};
				}
				return {
					kind: "text",
					text: `reply:${host.provider.captured.length} ${Array.from({ length: 45 }, (_, idx) => `segment-${host.provider.captured.length}-${idx}`).join(" ")}`,
				};
			},
			{ api: "anthropic-messages", defaultSettings: DEFAULT_ANTHROPIC_SETTINGS },
		);
		hosts.push(host);

		const parentShaping: ExtensionFactory = (pi) => {
			pi.on("before_agent_start", () => ({ systemPrompt: ["PARENT-EARLY-SYSTEM"] }));
			pi.on("context", (event) => ({
				messages: [{ role: "developer", content: [{ type: "text", text: "PARENT-EARLY-PREPENDED" }], timestamp: 1 }, ...event.messages],
			}));
		};

		const parent = await host.parent({
			extensions: [parentShaping],
			tools: [parentExtraTool],
			standbyTools: [standbyGoalTool],
			thinkingLevel: ThinkingLevel.High,
		});
		const payloadOf = (tag: string) => Array.from({ length: 220 }, (_, idx) => `${tag}-tok-${idx}`).join(" ");
		await parent.session.prompt(`TURN-1 ${payloadOf("alpha")}`);
		await parent.session.prompt(`TURN-2 ${payloadOf("beta")}`);
		await parent.session.prompt(`TURN-3 ${payloadOf("gamma")}`);
		await parent.session.prompt("FORK-NOW");

		const child = await host.child("Early", {
			tools: [childYieldTool],
			settingsOverrides: { "compaction.keepRecentTokens": 1200 },
			thinkingLevel: ThinkingLevel.High,
		});
		await child.session.prompt("TINY-CHILD-TURN");

		const live = anthropicCaptured(capturedAt(host, host.provider.captured.length - 1));
		const compactAt = host.provider.captured.length;
		await child.session.compact();
		const compact = anthropicCaptured(capturedAt(host, compactAt));
		expect(compact.body.compaction?.type).toBe("summarize");
		expect(compact.body.messages.length).toBeLessThan(live.body.messages.length);
		expect(sideRequestViolations(live, compact, "compaction-prefix")).toEqual([]);
		expect(JSON.stringify(compact.body.messages[0])).toContain("PARENT-EARLY-PREPENDED");
		expect(lastAnthropicCompactionSignature(child.sessionManager.getBranch())).toBe("sig_early_1");
	});

	test("divergent child thinkingLevel (low and off on parent vs high on child) and serviceTier align on live, compaction:remote, and /btw", async () => {
		for (const parentLevel of [ThinkingLevel.Low, ThinkingLevel.Off] as const) {
			const host = await forkHost(
				(request, captured) => {
					if (captured.api === "anthropic-messages" && captured.body.compaction?.type === "summarize") {
						return { kind: "compaction", content: `Summary ${parentLevel}`, signature: `sig_level_${parentLevel}` };
					}
					if (JSON.stringify(request.messages.at(-1) ?? "").includes("FORK-NOW")) {
						return {
							kind: "call",
							id: FORK_CALL,
							name: "fork_task",
							input: { context: "level alignment", tasks: [{ name: "LevelChild", task: "check", workspace: "shared" }] },
						};
					}
					return { kind: "text", text: `reply:${host.provider.captured.length}` };
				},
				{ api: "anthropic-messages", defaultSettings: DEFAULT_ANTHROPIC_SETTINGS },
			);
			hosts.push(host);

			const parent = await host.parent({
				tools: [parentExtraTool],
				standbyTools: [standbyGoalTool],
				settingsOverrides: { "providers.cacheRetention": "long" },
				thinkingLevel: parentLevel,
				serviceTier: "priority",
			});
			await parent.session.prompt("PARENT-TURN-1");
			await parent.session.prompt("FORK-NOW");

			const child = await host.child("LevelChild", {
				tools: [childYieldTool],
				settingsOverrides: { "providers.cacheRetention": "short" },
				thinkingLevel: ThinkingLevel.High,
			});
			await child.session.prompt("CHILD-TURN-1");
			await child.session.prompt("CHILD-TURN-2");

			const live = anthropicCaptured(capturedAt(host, host.provider.captured.length - 1));
			if (parentLevel === ThinkingLevel.Off) {
				expect(live.body.thinking).toBeUndefined();
			} else {
				expect(live.body.output_config).toEqual({ effort: "low" });
			}

			const btwAt = host.provider.captured.length;
			await child.session.runEphemeralTurn({ promptText: "progress check?" });
			const btw = anthropicCaptured(capturedAt(host, btwAt));
			expect(sideRequestViolations(live, btw, "side-extend")).toEqual([]);
			expect(child.session.thinkingLevel).toBe(parentLevel);
			if (parentLevel === ThinkingLevel.Off) {
				expect(child.session.agent.state.thinkingLevel).toBeUndefined();
			} else {
				const compactAt = host.provider.captured.length;
				await child.session.compact();
				const compact = anthropicCaptured(capturedAt(host, compactAt));
				expect(compact.body.compaction?.type).toBe("summarize");
				expect(sideRequestViolations(live, compact, "compaction-prefix")).toEqual([]);
				expect(lastAnthropicCompactionSignature(child.sessionManager.getBranch())).toBe(`sig_level_${parentLevel}`);
			}
		}
	});

	test("DateCwdReminderInjector controls across parent cwd change and isolated child cwd stay aligned across 1st and 2nd compaction", async () => {
		let compactSeq = 0;
		const host = await forkHost(
			(request, captured) => {
				if (captured.api === "anthropic-messages" && captured.body.compaction?.type === "summarize") {
					compactSeq += 1;
					return { kind: "compaction", content: `Cwd summary #${compactSeq}`, signature: `sig_cwd_${compactSeq}` };
				}
				if (JSON.stringify(request.messages.at(-1) ?? "").includes("FORK-NOW")) {
					return {
						kind: "call",
						id: FORK_CALL,
						name: "fork_task",
						input: { context: "cwd reminders", tasks: [{ name: "Isolated", task: "edit", workspace: "shared" }] },
					};
				}
				return { kind: "text", text: `reply:${host.provider.captured.length}` };
			},
			{ api: "anthropic-messages", defaultSettings: DEFAULT_ANTHROPIC_SETTINGS },
		);
		hosts.push(host);

		const cwdSystem: ExtensionFactory = (pi) => {
			pi.on("before_agent_start", () => ({ systemPrompt: ["PARENT-CWD-SYSTEM"] }));
		};
		let parentCwd = path.join(host.dir, "parent-dir-a");
		const parent = await host.parent({
			extensions: [cwdSystem],
			tools: [parentExtraTool],
			standbyTools: [standbyGoalTool],
			settingsOverrides: { "providers.cacheRetention": "long" },
			thinkingLevel: ThinkingLevel.High,
			dateCwdReminder: { getDate: () => "2026-12-14", getCwd: () => parentCwd },
		});
		await parent.session.prompt("PARENT-IN-DIR-A");
		parentCwd = path.join(host.dir, "parent-dir-b");
		await parent.session.prompt("FORK-NOW");

		const childCwd = path.join(host.dir, "child-worktree");
		const child = await host.child("Isolated", {
			tools: [childYieldTool],
			cwd: childCwd,
			settingsOverrides: { "providers.cacheRetention": "short" },
			thinkingLevel: ThinkingLevel.High,
			dateCwdReminder: { getDate: () => "2026-12-14", getCwd: () => childCwd },
		});
		await child.session.prompt("CHILD-STEP-1");
		await child.session.prompt("CHILD-STEP-2");
		await child.session.prompt("CHILD-STEP-3");

		const live1 = anthropicCaptured(capturedAt(host, host.provider.captured.length - 1));
		expect(JSON.stringify(live1.body.messages)).toContain("parent-dir-b");
		expect(JSON.stringify(live1.body.messages)).toContain("child-worktree");

		const compact1At = host.provider.captured.length;
		await child.session.compact();
		const compact1 = anthropicCaptured(capturedAt(host, compact1At));
		expect(compact1.body.compaction?.type).toBe("summarize");
		expect(sideRequestViolations(live1, compact1, "compaction-prefix")).toEqual([]);
		expect(lastAnthropicCompactionSignature(child.sessionManager.getBranch())).toBe("sig_cwd_1");

		await child.session.prompt("CHILD-POST-1");
		await child.session.prompt("CHILD-POST-2");
		await child.session.prompt("CHILD-POST-3");
		const live2 = anthropicCaptured(capturedAt(host, host.provider.captured.length - 1));
		const compact2At = host.provider.captured.length;
		await child.session.compact();
		const compact2 = anthropicCaptured(capturedAt(host, compact2At));
		expect(compact2.body.compaction?.type).toBe("summarize");
		expect(sideRequestViolations(live2, compact2, "compaction-prefix")).toEqual([]);
		expect(lastAnthropicCompactionSignature(child.sessionManager.getBranch())).toBe("sig_cwd_2");
	});

	test("forking from a parked source preserves inactiveTools, cacheRetention, reasoning, and promptCacheKey through compaction:remote", async () => {
		let forkSeq = 0;
		const host = await forkHost(
			(request, captured) => {
				if (captured.api === "anthropic-messages" && captured.body.compaction?.type === "summarize") {
					return { kind: "compaction", content: "Parked child summary", signature: "sig_parked_1" };
				}
				const last = JSON.stringify(request.messages.at(-1) ?? "");
				if (last.includes("FORK-WORKER")) {
					forkSeq += 1;
					return {
						kind: "call",
						id: `${FORK_CALL}_${forkSeq}`,
						name: "fork_task",
						input: { context: "spawn worker", tasks: [{ name: "WorkerA", task: "investigate", workspace: "shared" }] },
					};
				}
				if (last.includes("FORK-FROM-PARKED")) {
					forkSeq += 1;
					return {
						kind: "call",
						id: `${FORK_CALL}_${forkSeq}`,
						name: "fork_task",
						input: { context: "continue worker", tasks: [{ name: "ChildB", from: "WorkerA", task: "finish", workspace: "shared" }] },
					};
				}
				return { kind: "text", text: `reply:${host.provider.captured.length}` };
			},
			{ api: "anthropic-messages", defaultSettings: DEFAULT_ANTHROPIC_SETTINGS },
		);
		hosts.push(host);

		const parent = await host.parent({
			tools: [parentExtraTool],
			standbyTools: [standbyGoalTool],
			settingsOverrides: { "providers.cacheRetention": "long" },
			thinkingLevel: ThinkingLevel.Medium,
		});
		await parent.session.prompt("WARM-PARENT");
		await parent.session.prompt("FORK-WORKER");

		const workerA = await host.child("WorkerA", {
			tools: [childYieldTool],
			settingsOverrides: { "providers.cacheRetention": "short" },
			thinkingLevel: ThinkingLevel.High,
		});
		await workerA.session.prompt("WORKER-A-TURN-1");
		await workerA.session.prompt("WORKER-A-TURN-2");
		await host.park(workerA, "WorkerA");

		await parent.session.prompt("FORK-FROM-PARKED");

		const childB = await host.child("ChildB", {
			tools: [childYieldTool],
			settingsOverrides: { "providers.cacheRetention": "short" },
			thinkingLevel: ThinkingLevel.High,
		});
		await childB.session.prompt("CHILD-B-TURN-1");
		await childB.session.prompt("CHILD-B-TURN-2");

		const live = anthropicCaptured(capturedAt(host, host.provider.captured.length - 1));
		expect(live.body.output_config).toEqual({ effort: "medium" });
		const compactAt = host.provider.captured.length;
		await childB.session.compact();
		const compact = anthropicCaptured(capturedAt(host, compactAt));
		expect(compact.body.compaction?.type).toBe("summarize");
		expect(sideRequestViolations(live, compact, "compaction-prefix")).toEqual([]);
		expect(JSON.stringify(compact.body.tools)).toContain('"_goal"');
		expect(JSON.stringify(compact.body.system)).toContain('"ttl":"1h"');
		expect(lastAnthropicCompactionSignature(childB.sessionManager.getBranch())).toBe("sig_parked_1");
	});

	test("compaction:handoff and /btw side requests extend the live turn's cached prefix before and after compaction", async () => {
		const host = await forkHost(
			(request, captured) => {
				const last = JSON.stringify(request.messages.at(-1) ?? "");
				if (last.includes("FORK-NOW")) {
					return {
						kind: "call",
						id: FORK_CALL,
						name: "fork_task",
						input: { context: "handoff and btw", tasks: [{ name: "SideChild", task: "work", workspace: "shared" }] },
					};
				}
				if (captured.api === "anthropic-messages" && captured.body.compaction === undefined && last.includes("## Goal")) {
					return { kind: "text", text: "## Goal\nContinue work cleanly.\n\n## Progress\nStep 1 done." };
				}
				return { kind: "text", text: `reply:${host.provider.captured.length}` };
			},
			{ api: "anthropic-messages", defaultSettings: { "compaction.methodOrder": ["handoff"], "compaction.keepRecentTokens": 1 } },
		);
		hosts.push(host);

		const parentShaping: ExtensionFactory = (pi) => {
			pi.on("before_agent_start", () => ({ systemPrompt: ["HANDOFF-PARENT-SYSTEM"] }));
		};
		const parent = await host.parent({
			extensions: [parentShaping],
			tools: [parentExtraTool],
			standbyTools: [standbyGoalTool],
			settingsOverrides: { "providers.cacheRetention": "long" },
			thinkingLevel: ThinkingLevel.High,
			serviceTier: "priority",
		});
		await parent.session.prompt("PARENT-1");
		await parent.session.prompt("FORK-NOW");

		const child = await host.child("SideChild", {
			tools: [childYieldTool],
			settingsOverrides: { "providers.cacheRetention": "short" },
			thinkingLevel: ThinkingLevel.Low,
		});
		await child.session.prompt("CHILD-1");
		await child.session.prompt("CHILD-2");

		const liveBefore = anthropicCaptured(capturedAt(host, host.provider.captured.length - 1));
		const btwBeforeAt = host.provider.captured.length;
		await child.session.runEphemeralTurn({ promptText: "what is your current status?" });
		const btwBefore = anthropicCaptured(capturedAt(host, btwBeforeAt));
		expect(sideRequestViolations(liveBefore, btwBefore, "side-extend")).toEqual([]);

		const handoffAt = host.provider.captured.length;
		await child.session.compact(undefined, { mode: "handoff" });
		const handoffReq = anthropicCaptured(capturedAt(host, handoffAt));
		expect(sideRequestViolations(liveBefore, handoffReq, "side-extend")).toEqual([]);

		await child.session.prompt("CHILD-POST-HANDOFF-1");
		const liveAfter = anthropicCaptured(capturedAt(host, host.provider.captured.length - 1));
		const btwAfterAt = host.provider.captured.length;
		await child.session.runEphemeralTurn({ promptText: "status after handoff?" });
		const btwAfter = anthropicCaptured(capturedAt(host, btwAfterAt));
		expect(sideRequestViolations(liveAfter, btwAfter, "side-extend")).toEqual([]);
	});

	test("OpenAI Responses compaction:remote matches the live turn's instructions, prompt_cache_key, and input prefix", async () => {
		const host = await forkHost(
			(request, captured) => {
				if (captured.api === "openai-responses" && captured.path.endsWith("/responses/compact")) {
					return { kind: "responses_compaction", encryptedContent: "enc_responses_compact_1" };
				}
				if (JSON.stringify(request.messages.at(-1) ?? "").includes("FORK-NOW")) {
					return {
						kind: "call",
						id: FORK_CALL,
						name: "fork_task",
						input: { context: "responses compact", tasks: [{ name: "RespChild", task: "do work", workspace: "shared" }] },
					};
				}
				return { kind: "text", text: `reply:${host.provider.captured.length}` };
			},
			{
				api: "openai-responses",
				defaultSettings: {
					"compaction.methodOrder": ["remote"],
					"compaction.keepRecentTokens": 1,
					"compaction.reserveTokens": 4096,
				},
			},
		);
		hosts.push(host);

		const parentShaping: ExtensionFactory = (pi) => {
			pi.on("before_agent_start", () => ({ systemPrompt: ["RESPONSES-PARENT-INSTRUCTIONS"] }));
		};
		const parent = await host.parent({
			extensions: [parentShaping],
			tools: [parentExtraTool],
			thinkingLevel: ThinkingLevel.Medium,
		});
		await parent.session.prompt("PARENT-RESP-1");
		await parent.session.prompt("FORK-NOW");

		const child = await host.child("RespChild", {
			tools: [childYieldTool],
			thinkingLevel: ThinkingLevel.High,
		});
		await child.session.prompt("CHILD-RESP-1");
		await child.session.prompt("CHILD-RESP-2");
		await child.session.prompt("CHILD-RESP-3");

		const live = responsesCaptured(capturedAt(host, host.provider.captured.length - 1));
		expect(live.body.prompt_cache_key).toBeTruthy();

		const btwAt = host.provider.captured.length;
		await child.session.runEphemeralTurn({ promptText: "responses side check?" });
		const btw = responsesCaptured(capturedAt(host, btwAt));
		expect(sideRequestViolations(live, btw, "side-extend")).toEqual([]);

		const compactAt = host.provider.captured.length;
		await child.session.compact();
		const compact = responsesCaptured(capturedAt(host, compactAt));
		expect(compact.path.endsWith("/responses/compact")).toBe(true);
		expect(sideRequestViolations(live, compact, "compaction-prefix")).toEqual([]);
		expect(compact.body.prompt_cache_key).toBe(live.body.prompt_cache_key);

		const postCompactAt = host.provider.captured.length;
		await child.session.prompt("CHILD-RESP-AFTER-COMPACT");
		const postCompact = responsesCaptured(capturedAt(host, postCompactAt));
		expect(JSON.stringify(postCompact.body.input)).toContain("enc_responses_compact_1");
		expect(postCompact.body.prompt_cache_key).toBe(live.body.prompt_cache_key);
	});

	test("multi-extension composition (fork-task + user-prompt-inject + subagent-progress) stays aligned across 1st and 2nd compaction", async () => {
		let compactSeq = 0;
		const host = await forkHost(
			(request, captured) => {
				if (captured.api === "anthropic-messages" && captured.body.compaction?.type === "summarize") {
					compactSeq += 1;
					return { kind: "compaction", content: `Composed summary #${compactSeq}`, signature: `sig_composed_${compactSeq}` };
				}
				if (JSON.stringify(request.messages.at(-1) ?? "").includes("FORK-NOW")) {
					return {
						kind: "call",
						id: FORK_CALL,
						name: "fork_task",
						input: { context: "composition", tasks: [{ name: "Composed", task: "run", workspace: "shared" }] },
					};
				}
				return { kind: "text", text: `reply:${host.provider.captured.length}` };
			},
			{ api: "anthropic-messages", defaultSettings: DEFAULT_ANTHROPIC_SETTINGS },
		);
		hosts.push(host);

		await fs.writeFile(path.join(host.cwd, "PROMPT-INJECT-composed.md"), '---\ntarget: "*"\n---\ncomposed inject {{user_prompt[0]}}\n');

		const parent = await host.parent({
			extensions: [installUserPromptInject],
			tools: [parentExtraTool],
			standbyTools: [standbyGoalTool],
			settingsOverrides: { "providers.cacheRetention": "long" },
			thinkingLevel: ThinkingLevel.High,
		});
		await parent.session.prompt("ROOT-USER-PROMPT");
		await parent.session.prompt("FORK-NOW");

		const child = await host.child("Composed", {
			extensions: [installUserPromptInject],
			tools: [childYieldTool],
			settingsOverrides: { "providers.cacheRetention": "short" },
			thinkingLevel: ThinkingLevel.High,
		});
		await child.session.prompt("COMPOSED-CHILD-1");
		await child.session.prompt("COMPOSED-CHILD-2");
		await child.session.prompt("COMPOSED-CHILD-3");

		const live1 = anthropicCaptured(capturedAt(host, host.provider.captured.length - 1));
		const compact1At = host.provider.captured.length;
		await child.session.compact();
		const compact1 = anthropicCaptured(capturedAt(host, compact1At));
		expect(compact1.body.compaction?.type).toBe("summarize");
		expect(sideRequestViolations(live1, compact1, "compaction-prefix")).toEqual([]);
		expect(lastAnthropicCompactionSignature(child.sessionManager.getBranch())).toBe("sig_composed_1");

		await child.session.prompt("COMPOSED-AFTER-1");
		await child.session.prompt("COMPOSED-AFTER-2");
		await child.session.prompt("COMPOSED-AFTER-3");

		const live2 = anthropicCaptured(capturedAt(host, host.provider.captured.length - 1));
		const compact2At = host.provider.captured.length;
		await child.session.compact();
		const compact2 = anthropicCaptured(capturedAt(host, compact2At));
		expect(compact2.body.compaction?.type).toBe("summarize");
		expect(sideRequestViolations(live2, compact2, "compaction-prefix")).toEqual([]);
		expect(lastAnthropicCompactionSignature(child.sessionManager.getBranch())).toBe("sig_composed_2");
		expect(host.errors).toEqual([]);
	});
});
