import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import type { AssistantMessage, StopReason } from "@oh-my-pi/pi-ai";
import { getBundledModel, THINKING_EFFORTS } from "@oh-my-pi/pi-catalog";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	type AnswerStopReason,
	type AttemptBudget,
	completeResolvedRoles,
	type RoleChainPorts,
	type RoleChainReply,
} from "../extensions/_shared/role-chain.ts";
import type { RoleModel } from "../extensions/_shared/roles.ts";
import { stubExtensionContext } from "../omomp-shared/host-stub.ts";
import { MAIN_AGENT } from "./extension-harness.ts";

type Outcome = "hang" | "error" | "aborted-reply" | "length" | "toolUse" | "answer";
const outcomes = new Map<string, Outcome>();
const seen: { id: string; signal: AbortSignal | undefined }[] = [];

const BASE_MODEL = getBundledModel("anthropic", "claude-haiku-4-5");

const reply = (id: string, stopReason: StopReason, text?: string, errorMessage?: string): AssistantMessage => ({
	role: "assistant",
	content: text === undefined ? [] : [{ type: "text", text }],
	api: BASE_MODEL.api,
	provider: "p",
	model: id,
	usage: {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	},
	stopReason,
	errorMessage,
	timestamp: Date.now(),
});

const ports: RoleChainPorts = {
	complete: async (model, _context, options) => {
		const signal = options?.signal;
		seen.push({ id: model.id, signal });
		const outcome = outcomes.get(model.id) ?? "answer";
		switch (outcome) {
			case "hang": {
				const aborted = Promise.withResolvers<void>();
				signal?.addEventListener("abort", () => aborted.resolve(), { once: true });
				await aborted.promise;
				return reply(model.id, "aborted");
			}
			case "aborted-reply":
				return reply(model.id, "aborted");
			case "error":
				return reply(model.id, "error", undefined, "boom");
			case "length":
			case "toolUse":
				return reply(model.id, outcome, `cut from ${model.id}`);
			case "answer":
				return reply(model.id, "stop", `answer from ${model.id}`);
		}
	},
};

const keyless = new Set<string>();
let refusal: Error | undefined;
const sessionManager = SessionManager.inMemory("/repo");
AgentRegistry.global().register({
	id: "chain",
	displayName: "chain",
	kind: "main",
	status: "running",
	sessionFile: "/tmp/role-chain-session.jsonl",
	session: {
		sessionId: sessionManager.getSessionId(),
		sessionManager,
		modelRegistry: {
			getApiKey: async (model: { id: string }) => (keyless.has(model.id) ? undefined : "key"),
			resolver: () => undefined,
		},
		costGate: {
			admit: () => {
				if (refusal !== undefined) throw refusal;
			},
			record: () => {},
		},
		agent: { telemetry: undefined, metadataForProvider: () => undefined },
	} as unknown as AgentSession,
});
afterAll(() => AgentRegistry.resetGlobalForTests());

let chain: RoleModel[] = [];

const model = (id: string): RoleModel => ({
	role: "default",
	model: { ...BASE_MODEL, provider: "p", id },
	level: undefined,
});
const EFFORT = THINKING_EFFORTS[0] as (typeof THINKING_EFFORTS)[number];
const ACCEPT_ALL = () => true;
const ACCEPT_STOP = (stopReason: AnswerStopReason) => stopReason === "stop";
const ctx = stubExtensionContext({ agent: { ...MAIN_AGENT, id: "chain" } });

const run = (signal: AbortSignal, budget: AttemptBudget, accepts: (stopReason: AnswerStopReason) => boolean): Promise<RoleChainReply> =>
	completeResolvedRoles(ctx, { kind: "resolved", purpose: "default", models: chain }, "sys", "p", EFFORT, signal, budget, accepts, ports);

beforeEach(() => {
	outcomes.clear();
	seen.length = 0;
	keyless.clear();
	refusal = undefined;
	chain = [model("a"), model("b"), model("c")];
});

describe("completeRoleChain per-attempt admission", () => {
	test("a model without credentials records a failure and the next model answers", async () => {
		keyless.add("a");
		const reply = await run(new AbortController().signal, { kind: "whole" }, ACCEPT_ALL);
		expect(reply).toMatchObject({ kind: "text", text: "answer from b", failures: ["p/a: no API key"] });
		expect(seen.map((call) => call.id)).toEqual(["b"]);
	});

	test("a cost-cap refusal ends the chain with that refusal, sending nothing", async () => {
		refusal = new Error("session cost cap reached");
		const reply = await run(new AbortController().signal, { kind: "whole" }, ACCEPT_ALL);
		expect(reply).toEqual({ kind: "error", error: refusal });
		expect(seen).toEqual([]);
	});
});

describe("completeRoleChain whole budget", () => {
	test("a provider aborted reply ends the pass as aborted, without trying the next model", async () => {
		outcomes.set("a", "aborted-reply");
		const reply = await run(new AbortController().signal, { kind: "whole" }, ACCEPT_ALL);
		expect(reply).toEqual({ kind: "aborted" });
		expect(seen.map((call) => call.id)).toEqual(["a"]);
	});

	test("a caller signal that timed out ends the pass as deadline", async () => {
		outcomes.set("a", "hang");
		const signal = AbortSignal.timeout(50);
		const reply = await run(signal, { kind: "whole" }, ACCEPT_ALL);
		expect(reply).toEqual({ kind: "deadline" });
		expect(seen.map((call) => call.id)).toEqual(["a"]);
	});

	test("an external abort of the caller signal ends the pass as aborted", async () => {
		outcomes.set("a", "hang");
		const controller = new AbortController();
		setTimeout(() => controller.abort(), 20);
		const reply = await run(controller.signal, { kind: "whole" }, ACCEPT_ALL);
		expect(reply).toEqual({ kind: "aborted" });
		expect(seen.map((call) => call.id)).toEqual(["a"]);
	});

	test("an error reply records a failure line and moves on", async () => {
		outcomes.set("a", "error");
		const reply = await run(new AbortController().signal, { kind: "whole" }, ACCEPT_ALL);
		expect(reply).toMatchObject({ kind: "text", text: "answer from b", failures: ["p/a: boom"] });
	});

	test("attempts run under the caller's signal alone", async () => {
		const signal = new AbortController().signal;
		await run(signal, { kind: "whole" }, ACCEPT_ALL);
		expect(seen[0]?.signal).toBe(signal);
	});
});

describe("completeRoleChain split budget", () => {
	test("a hanging model costs its share of the budget and the chain answers from the next model", async () => {
		outcomes.set("a", "hang");
		const started = Date.now();
		const reply = await run(
			new AbortController().signal,
			{
				kind: "split",
				deadlineAt: Date.now() + 300,
			},
			ACCEPT_ALL,
		);
		const elapsed = Date.now() - started;
		expect(reply).toMatchObject({ kind: "text", text: "answer from b", failures: ["p/a: attempt timeout"] });
		expect(elapsed).toBeGreaterThanOrEqual(90);
		expect(elapsed).toBeLessThan(1000);
	});

	test("with every model hanging, the outer signal ends the pass as deadline", async () => {
		outcomes.set("a", "hang");
		outcomes.set("b", "hang");
		outcomes.set("c", "hang");
		const signal = AbortSignal.timeout(150);
		const reply = await run(
			signal,
			{
				kind: "split",
				deadlineAt: Date.now() + 150,
			},
			ACCEPT_ALL,
		);
		expect(reply).toEqual({ kind: "deadline" });
	});

	test("a provider aborted reply with the outer signal live is an attempt failure, not an abort", async () => {
		outcomes.set("a", "aborted-reply");
		const reply = await run(
			new AbortController().signal,
			{
				kind: "split",
				deadlineAt: Date.now() + 10_000,
			},
			ACCEPT_ALL,
		);
		expect(reply).toMatchObject({ kind: "text", text: "answer from b", failures: ["p/a: attempt timeout"] });
	});

	test("an empty chain is no-model", async () => {
		chain = [];
		const reply = await run(
			new AbortController().signal,
			{
				kind: "split",
				deadlineAt: Date.now() + 1000,
			},
			ACCEPT_ALL,
		);
		expect(reply).toEqual({ kind: "no-model" });
	});
});

describe("completeRoleChain stop reasons", () => {
	test("the caller that accepts length gets the cut answer with its stop reason", async () => {
		outcomes.set("a", "length");
		const reply = await run(new AbortController().signal, { kind: "whole" }, ACCEPT_ALL);
		expect(reply).toMatchObject({ kind: "text", text: "cut from a", stopReason: "length", failures: [] });
		expect(seen.map((call) => call.id)).toEqual(["a"]);
	});

	test("a rejected length reply records a failure line and moves to the next model", async () => {
		outcomes.set("a", "length");
		const reply = await run(new AbortController().signal, { kind: "whole" }, ACCEPT_STOP);
		expect(reply).toMatchObject({ kind: "text", text: "answer from b", stopReason: "stop", failures: ["p/a: length"] });
	});

	test("a rejected toolUse reply records a failure line and moves to the next model", async () => {
		outcomes.set("a", "toolUse");
		const reply = await run(new AbortController().signal, { kind: "whole" }, ACCEPT_STOP);
		expect(reply).toMatchObject({ kind: "text", text: "answer from b", failures: ["p/a: toolUse"] });
	});
});
