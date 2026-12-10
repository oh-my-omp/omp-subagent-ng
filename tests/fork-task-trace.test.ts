import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent";
import {
	type ForkHost,
	forkHost,
	lastMessageIsToolResult,
	lastMessageMentions,
	type Reply,
	toolOutcome,
	type WireRequest,
	wireRequestSchema,
} from "./fork-task-host.ts";
import { siblingViolations, type TranscriptText, wirePrefixViolations } from "./fork-task-oracle.ts";

const FORK_CALL = "call_fork";
const SIBLINGS = ["Alpha", "Beta", "Gamma"] as const;
const RUNNABLE = ["Alpha", "Beta"] as const;

const forkInput = {
	context: "trace batch",
	tasks: [
		{ name: "Alpha", task: "inspect a", workspace: "shared" },
		{ name: "Beta", task: "inspect b", workspace: "shared" },
		{ name: "Gamma", task: "edit c", workspace: "isolated_from_caller" },
	],
};

function script(request: WireRequest): Reply {
	if (lastMessageMentions(request, "FORK-NOW")) return { kind: "call", id: FORK_CALL, name: "fork_task", input: forkInput };
	if (lastMessageIsToolResult(request)) return { kind: "text", text: "parent done" };
	if (lastMessageMentions(request, "TURN-ONE")) return { kind: "text", text: "ack TURN-ONE" };
	return { kind: "text", text: "child done" };
}

const parentRequestShaping: ExtensionFactory = (pi) => {
	pi.on("before_agent_start", () => ({ systemPrompt: ["PARENT-SYSTEM-PROMPT"] }));
	pi.on("context", (event) => ({
		messages: event.messages.map((message, index) =>
			index === 0 && message.role === "user"
				? {
						...message,
						content: [
							{ type: "text" as const, text: "PARENT-CONTEXT" },
							...(typeof message.content === "string" ? [{ type: "text" as const, text: message.content }] : message.content),
						],
					}
				: message,
		),
	}));
};

const hosts: ForkHost[] = [];

afterEach(async () => {
	for (const host of hosts.splice(0)) await host.close();
});

function requestAt(host: ForkHost, index: number): WireRequest {
	const request = host.provider.requests[index];
	if (!request) throw new Error(`the provider received ${host.provider.requests.length} requests, not ${index + 1}`);
	return request;
}

async function forkedBatch() {
	const host = await forkHost(script);
	hosts.push(host);
	const parent = await host.parent([parentRequestShaping]);
	await parent.session.prompt("TURN-ONE");
	await parent.session.prompt("FORK-NOW");
	const forkRequest = requestAt(host, 1);
	return { host, parent, forkRequest, parentNext: requestAt(host, 2), inherited: forkRequest.messages.length + 1 };
}

async function siblingsOf(host: ForkHost): Promise<TranscriptText[]> {
	return Promise.all(
		SIBLINGS.map(async (name) => ({
			name: `${name}.jsonl`,
			text: await fs.readFile(path.join(host.artifactsDir(), `${name}.jsonl`), "utf8"),
		})),
	);
}

async function firstChildRequest(host: ForkHost, name: string, extensions: readonly ExtensionFactory[] = []): Promise<WireRequest> {
	const child = await host.child(name, extensions);
	const before = host.provider.requests.length;
	await child.session.prompt(`assignment for ${name}`);
	return requestAt(host, before);
}

function lineIndexOf(text: string, needle: string): number {
	return text.split("\n").findIndex((line) => line.includes(needle));
}

function replaceLine(text: string, index: number, edit: (line: string) => string): string {
	return text
		.split("\n")
		.map((line, at) => (at === index ? edit(line) : line))
		.join("\n");
}

describe("fork_task trace invariants", () => {
	test("each child's first request extends the parent's request through its response, and siblings share one frozen prefix", async () => {
		const { host, parent, forkRequest, parentNext, inherited } = await forkedBatch();
		expect(toolOutcome(parent.session.agent.state.messages, FORK_CALL)).toEqual({ isError: false, text: "dispatched" });
		expect(host.spawned).toEqual([...SIBLINGS]);
		expect(JSON.stringify(forkRequest.messages[0])).toContain("PARENT-SYSTEM-PROMPT");
		expect(JSON.stringify(forkRequest.messages[1])).toContain("PARENT-CONTEXT");
		const siblings = await siblingsOf(host);
		expect(siblings.filter((sibling) => sibling.text.includes("PARENT-CONTEXT"))).toEqual([]);
		expect(siblingViolations(siblings)).toEqual([]);
		for (const name of RUNNABLE) {
			const request = await firstChildRequest(host, name);
			expect(wirePrefixViolations(parentNext, inherited, request)).toEqual([]);
			expect(JSON.stringify(request.messages.at(-1))).toContain(`assignment for ${name}`);
		}
		expect(host.errors).toEqual([]);
		expect(host.logs.filter((record) => record.level === "warn" || record.level === "error")).toEqual([]);
	});

	test("a probe extension that rewrites inherited history in the child's payload is reported at the rewritten message", async () => {
		const { host, parentNext, inherited } = await forkedBatch();
		const rewritten = parentNext.messages.findIndex((message) => JSON.stringify(message).includes("ack TURN-ONE"));
		expect(rewritten).toBeGreaterThan(0);
		const rewriteHistory: ExtensionFactory = (pi) => {
			pi.on("before_provider_request", (event) => {
				const payload = wireRequestSchema.parse(event.payload);
				return {
					...payload,
					messages: payload.messages.map((message): unknown => JSON.parse(JSON.stringify(message).replace("ack TURN-ONE", "ack TURN-1"))),
				};
			});
		};
		const request = await firstChildRequest(host, "Alpha", [rewriteHistory]);
		expect(wirePrefixViolations(parentNext, inherited, request)).toEqual([
			{ at: `messages[${rewritten}]`, detail: expect.stringContaining("ack TURN-1") },
		]);
	});

	test("a probe extension that drops the parent's response from the child's context is reported where the response belongs", async () => {
		const { host, parentNext, inherited } = await forkedBatch();
		const dropResponse: ExtensionFactory = (pi) => {
			pi.on("context", (event) => ({
				messages: event.messages.filter(
					(message) =>
						message.role !== "assistant" || !message.content.some((part) => part.type === "toolCall" && part.name === "fork_task"),
				),
			}));
		};
		const request = await firstChildRequest(host, "Alpha", [dropResponse]);
		expect(wirePrefixViolations(parentNext, inherited, request)).toEqual([
			{ at: `messages[${inherited - 1}]`, detail: expect.stringContaining("fork_task") },
		]);
	});

	test("tampering one sibling's transcript is reported at the tampered line", async () => {
		const { host } = await forkedBatch();
		const [alpha, beta, gamma] = await siblingsOf(host);
		if (!alpha || !beta || !gamma) throw new Error("the batch did not stage three siblings");
		const inheritedLine = lineIndexOf(beta.text, "ack TURN-ONE");
		expect(inheritedLine).toBeGreaterThan(1);
		const betaLines = beta.text.split("\n").filter((line) => line !== "");
		const alphaId = JSON.stringify(JSON.parse(alpha.text.split("\n")[1] ?? "{}").id);
		const betaId = JSON.stringify(JSON.parse(beta.text.split("\n")[1] ?? "{}").id);
		const gammaNotice = gamma.text.split("\n").filter((line) => line !== "").length - 1;

		const tampered: ReadonlyArray<readonly [TranscriptText, string]> = [
			[
				{ name: beta.name, text: replaceLine(beta.text, inheritedLine, (line) => line.replace("ack TURN-ONE", "ack TURN-1NE")) },
				`Beta.jsonl:${inheritedLine + 1}`,
			],
			[{ name: beta.name, text: replaceLine(beta.text, 1, (line) => `${line} `) }, "Beta.jsonl:2"],
			[{ name: beta.name, text: replaceLine(beta.text, 1, (line) => line.replace(betaId, alphaId)) }, "Beta.jsonl:2"],
			[
				{ name: beta.name, text: replaceLine(beta.text, betaLines.length - 2, (line) => line.replace('"parentId":"', '"parentId":"x')) },
				`Beta.jsonl:${betaLines.length - 1}`,
			],
			[
				{ name: gamma.name, text: replaceLine(gamma.text, gammaNotice, (line) => line.replace('"parentId":"', '"parentId":"x')) },
				`Gamma.jsonl:${gammaNotice + 1}`,
			],
		];
		for (const [sibling, at] of tampered) {
			const siblings = [alpha, beta, gamma].map((original) => (original.name === sibling.name ? sibling : original));
			expect(siblingViolations(siblings).map((violation) => violation.at)).toEqual([at]);
		}
	});
});
