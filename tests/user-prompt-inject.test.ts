import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { ToolResultMessage, UserMessage } from "@oh-my-pi/pi-ai";
import type { ExtensionAgentIdentity } from "@oh-my-pi/pi-coding-agent";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { installUserPromptInject } from "../extensions/user-prompt-inject/index.ts";
import { COMPACT_REGISTRY_SYMBOL } from "../omomp-shared/compact-handoff.ts";
import { stubExtensionApi, stubExtensionContext } from "../omomp-shared/host-stub.ts";
import { USER_INTENT_ENTRY, USER_INTENT_SOURCE, USER_INTENT_SYMBOL, type UserIntentSnapshot } from "../omomp-shared/user-intent.ts";
import {
	assistantToolCall,
	hostSessions,
	type LogRecord,
	loadExtension,
	MAIN_AGENT,
	recordingLogger,
	stubSessionHandle,
} from "./extension-harness.ts";

const root = mkdtempSync(join(tmpdir(), "osm-prompt-inject-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
afterEach(() => AgentRegistry.resetGlobalForTests());

const CONVERSATION: AgentMessage[] = [
	{ role: "user", content: "start the slice", timestamp: 1700 },
	{ role: "user", content: "and keep going", timestamp: 1701 },
];

const WORKER: ExtensionAgentIdentity = { kind: "sub", id: "Worker-1", name: "osm-worker", depth: 1, parentId: "Main" };

function userPrompt(text: string, attribution: "user" | "agent" = "user"): UserMessage {
	return { role: "user", content: [{ type: "text", text }], attribution, timestamp: 1 };
}

function developer(text: string): AgentMessage {
	return { role: "developer", content: [{ type: "text", text }], attribution: "agent", timestamp: 1700 };
}

type Workspace = { readonly cwd: string; readonly rootSession: SessionManager };

async function workspace(
	specs: Readonly<Record<string, string>>,
	prompts: readonly (UserMessage | ToolResultMessage)[],
): Promise<Workspace> {
	const top = mkdtempSync(join(root, "ws-"));
	const cwd = join(top, "packages", "app");
	mkdirSync(join(top, ".git"), { recursive: true });
	mkdirSync(join(top, ".omp"), { recursive: true });
	mkdirSync(cwd, { recursive: true });
	for (const [name, body] of Object.entries(specs))
		writeFileSync(join(name.startsWith("cwd/") ? cwd : join(top, ".omp"), name.replace(/^cwd\//, "")), body);
	const rootSession = SessionManager.create(top, top);
	for (const message of prompts) rootSession.appendMessage(message);
	rootSession.appendMessage(assistantToolCall("root-read", "read", { path: "README.md" }));
	await rootSession.flush();
	return { cwd, rootSession };
}

function registerRoot(rootSession: SessionManager | null): void {
	AgentRegistry.global().register({
		id: "Main",
		displayName: "Main",
		kind: "main",
		status: "running",
		session: rootSession === null ? null : stubSessionHandle({ instanceKey: "root-thread:1", sessionManager: rootSession }),
		sessionFile: rootSession?.getSessionFile(),
	});
}

async function start(cwd: string, agent: ExtensionAgentIdentity = WORKER, sessionManager: SessionManager = SessionManager.inMemory(cwd)) {
	const logs: LogRecord[] = [];
	const events = {};
	const loaded = await loadExtension(
		(api) =>
			installUserPromptInject(
				stubExtensionApi({
					on: api.on,
					appendEntry: () => {},
					events: events as unknown as Parameters<typeof stubExtensionApi>[0]["events"],
					logger: recordingLogger(logs),
				}),
			),
		{ cwd },
	);
	const ctx = stubExtensionContext({ agent, cwd, sessionManager, model: undefined });
	await loaded.emit({ type: "session_start" }, ctx);
	return {
		logs,
		sessionManager,
		warnings: () => logs.filter((log) => log.level === "warn").map((log) => log.message),
		beforeAgentStart: async () => {
			const results = await loaded.emit({ type: "before_agent_start", prompt: "go", systemPrompt: [], reason: "prompt" }, ctx);
			return results.find((item) => item !== undefined);
		},
		toolResult: async () => {
			const results = await loaded.emit(
				{
					type: "tool_result",
					toolCallId: "tc-1",
					toolName: "read",
					input: {},
					content: [{ type: "text", text: "ok" }],
					isError: false,
					details: undefined,
				},
				ctx,
			);
			return results.find((item) => item !== undefined);
		},
		turnStart: async () => {
			await loaded.emit({ type: "turn_start", turnIndex: 0, timestamp: Date.now() }, ctx);
		},
		agentEnd: async () => {
			await loaded.emit({ type: "agent_end", messages: [] }, ctx);
		},
		context: async (messages: AgentMessage[] = CONVERSATION) => {
			const [result] = await loaded.emit({ type: "context", messages }, ctx);
			return result;
		},
	};
}

const spec = (frontmatter: string, body: string): string => `---\n${frontmatter}\n---\n${body}\n`;

describe("user-prompt-inject", () => {
	test("renders scalar, negative, sliced and ask-answer placeholders into one developer block ahead of the untouched conversation", async () => {
		const ws = await workspace(
			{
				"PROMPT-INJECT-brief.md": spec(
					"target: osm-worker",
					"first={{user_prompt[0]}} last={{ user_prompt[-1] }}\n{{user_prompt[1:e]}}\n{{ ask_answers }}",
				),
			},
			[
				userPrompt("alpha"),
				userPrompt("delegated noise", "agent"),
				userPrompt("beta"),
				{
					role: "toolResult",
					toolCallId: "ask-1",
					toolName: "ask",
					content: [{ type: "text", text: "Postgres" }],
					isError: false,
					details: { answers: [{ name: "db", question: "Which DB?", answer: "Postgres" }] },
					timestamp: 2,
				},
				userPrompt("gamma"),
			],
		);
		registerRoot(ws.rootSession);
		const worker = await start(ws.cwd);
		const before = structuredClone(CONVERSATION);
		expect(await worker.context()).toEqual({
			messages: [
				developer(
					[
						'<user-prompt-inject name="brief">',
						"first=alpha last=gamma",
						'<user_prompt index="1">\nbeta\n</user_prompt>\n<user_prompt index="2">\ngamma\n</user_prompt>',
						'<ask_answer index="0">\nWhich DB? → Postgres\n</ask_answer>',
						"</user-prompt-inject>",
					].join("\n"),
				),
				...CONVERSATION,
			],
		});
		expect(CONVERSATION).toEqual(before);
		expect(worker.warnings()).toEqual([]);
	});

	test("out-of-range scalars render empty, negative slice bounds count from the end, and bounds clamp to the prompt list", async () => {
		const ws = await workspace(
			{
				"PROMPT-INJECT-bounds.md": spec(
					"target: '*'\nname: bounds",
					"[{{user_prompt[9]}}][{{user_prompt[-9]}}]{{user_prompt[-9:1]}}|{{user_prompt[2:1]}}|{{user_prompt[1:99]}}|{{user_prompt[-1:e]}}|{{user_prompt[0:-1]}}",
				),
			},
			[userPrompt("p0"), userPrompt("p1")],
		);
		registerRoot(ws.rootSession);
		const worker = await start(ws.cwd);
		expect(await worker.context()).toEqual({
			messages: [
				developer(
					'<user-prompt-inject name="bounds">\n[][]<user_prompt index="0">\np0\n</user_prompt>||<user_prompt index="1">\np1\n</user_prompt>|<user_prompt index="1">\np1\n</user_prompt>|<user_prompt index="0">\np0\n</user_prompt>\n</user-prompt-inject>',
				),
				...CONVERSATION,
			],
		});
	});

	test("targets match agent names case-insensitively, * matches every subagent, and anyone else gets the context unchanged", async () => {
		const ws = await workspace(
			{
				"PROMPT-INJECT-named.md": spec('target: [Osm-Worker, "osm-reviewer"]', "named {{user_prompt[0]}}"),
				"cwd/PROMPT-INJECT-everyone.md": spec("target: *", "everyone"),
			},
			[userPrompt("only")],
		);
		registerRoot(ws.rootSession);
		const worker = await start(ws.cwd);
		expect(await worker.context()).toEqual({
			messages: [
				developer(
					'<user-prompt-inject name="everyone">\neveryone\n</user-prompt-inject>\n\n<user-prompt-inject name="named">\nnamed only\n</user-prompt-inject>',
				),
				...CONVERSATION,
			],
		});
		const stranger = await start(ws.cwd, { ...WORKER, id: "Stranger-1", name: "osm-stranger" });
		expect(await stranger.context()).toEqual({
			messages: [developer('<user-prompt-inject name="everyone">\neveryone\n</user-prompt-inject>'), ...CONVERSATION],
		});
		const main = await start(ws.cwd, MAIN_AGENT);
		expect(await main.context()).toBeUndefined();
		expect(main.logs).toEqual([]);
	});

	test("the bundled user-goal spec reaches the mentor with reconciled intent reference and un-reconciled tail", async () => {
		const ws = await workspace({}, [userPrompt("ship the release")]);
		registerRoot(ws.rootSession);
		const mentor = await start(ws.cwd, { ...WORKER, id: "Mentor-1", name: "mentor:default" });
		const result = await mentor.context();
		expect(result).toMatchObject({ messages: [{ role: "developer", attribution: "agent" }, ...CONVERSATION] });
		expect(JSON.stringify(result)).toContain('<user-prompt-inject name=\\"user-goal\\">');
		expect(JSON.stringify(result)).toContain("<user-intent-reference>");
		expect(JSON.stringify(result)).toContain("NOT a direct instruction");
		expect(JSON.stringify(result)).toContain("ship the release");
		const worker = await start(ws.cwd);
		expect(await worker.context()).toBeUndefined();
	});

	test("installUserPromptInject idempotently attaches the shared user-intent coordinator on the main session", async () => {
		Reflect.deleteProperty(globalThis, USER_INTENT_SYMBOL);
		Reflect.deleteProperty(globalThis, COMPACT_REGISTRY_SYMBOL);
		const events = {};
		const compactingHandlers: ((event: unknown, ctx: unknown) => unknown)[] = [];
		const makeApi = () =>
			stubExtensionApi({
				on: ((name: string, fn: (event: unknown, ctx: unknown) => unknown) => {
					if (name === "session.compacting") compactingHandlers.push(fn);
				}) as unknown as Parameters<typeof stubExtensionApi>[0]["on"],
				appendEntry: () => {},
				events: events as unknown as Parameters<typeof stubExtensionApi>[0]["events"],
				logger: recordingLogger([]),
			});
		installUserPromptInject(makeApi());
		installUserPromptInject(makeApi());
		expect(compactingHandlers.length).toBe(1);
		const sm = SessionManager.inMemory(root);
		sm.appendMessage(userPrompt("main goal"));
		const ctx = stubExtensionContext({ agent: MAIN_AGENT, cwd: root, sessionManager: sm, model: undefined });
		const res = (await compactingHandlers[0]?.({ type: "session.compacting", sessionId: "s", messages: [] }, ctx)) as
			| { context?: string[] }
			| undefined;
		const items = res?.context ?? [];
		expect(items.join("\n")).toContain(`harness-provided [${USER_INTENT_SOURCE}]`);
		const guidance = items.find((item) => item.startsWith(`guidance [${USER_INTENT_SOURCE}]\n`));
		expect(guidance).toBeDefined();
		expect(guidance).toContain("<user-intent-reference>");
		expect(guidance).toContain("main goal");
	});

	test("user_intent injects snapshot plus un-reconciled tail, freezes the initial prefix across turns, delivers updates via delta stream, and retracts after root branch rewind", async () => {
		const ws = await workspace({ "PROMPT-INJECT-intent.md": spec("target: *\nname: intent", "{{user_intent}}") }, [
			userPrompt("initial goal"),
		]);
		const firstEntryId = ws.rootSession.getBranch().find((entry) => entry.type === "message" && entry.message.role === "user")?.id;
		if (firstEntryId === undefined) throw new Error("missing first user entry");
		const snapshot: UserIntentSnapshot = {
			version: 1,
			coveredThroughEntryId: firstEntryId,
			groups: [
				{
					id: "g1",
					topic: "Release",
					status: "active",
					summary: "Ship the reconciled goal",
					anchors: [{ entryId: firstEntryId, quote: "initial goal" }],
				},
			],
			rulings: [],
			openQuestions: [],
		};
		ws.rootSession.appendCustomEntry(USER_INTENT_ENTRY, snapshot);
		const baselineLeaf = ws.rootSession.appendMessage(userPrompt("tail clarification"));
		await ws.rootSession.flush();
		registerRoot(ws.rootSession);

		const worker = await start(ws.cwd);
		const turn1 = (await worker.context()) as { messages: AgentMessage[] };
		expect(turn1.messages.length).toBe(1 + CONVERSATION.length);
		const initialHead = turn1.messages[0];
		expect(JSON.stringify(initialHead)).toContain("Ship the reconciled goal");
		expect(JSON.stringify(initialHead)).toContain("tail clarification");
		expect(await worker.beforeAgentStart()).toBeUndefined();

		ws.rootSession.appendMessage(userPrompt("brand new requirement"));
		await ws.rootSession.flush();
		const turn2 = (await worker.context()) as { messages: AgentMessage[] };
		expect(turn2.messages[0]).toEqual(initialHead);
		expect(turn2.messages.length).toBe(1 + CONVERSATION.length);

		const persisted = (await worker.beforeAgentStart()) as { message?: { content?: string } } | undefined;
		expect(persisted?.message?.content).toContain(`<system-reminder source="${USER_INTENT_SOURCE}">`);
		expect(persisted?.message?.content).toContain("brand new requirement");
		worker.sessionManager.appendCustomMessageEntry(USER_INTENT_SOURCE, persisted?.message?.content ?? "", false, undefined, "agent");
		expect(await worker.beforeAgentStart()).toBeUndefined();

		ws.rootSession.branch(baselineLeaf);
		ws.rootSession.appendMessage(assistantToolCall("after-rewind", "read", { path: "README.md" }));
		await ws.rootSession.flush();
		const retracted = (await worker.beforeAgentStart()) as { message?: { content?: string } } | undefined;
		expect(retracted?.message?.content).toContain(`<system-reminder source="${USER_INTENT_SOURCE}">`);
		expect(retracted?.message?.content).toContain(`The earlier reminders from ${USER_INTENT_SOURCE} no longer apply.`);
		const toolRetracted = (await worker.toolResult()) as { additionalContext?: string } | undefined;
		expect(toolRetracted?.additionalContext).toContain(`The earlier reminders from ${USER_INTENT_SOURCE} no longer apply.`);
	});

	test("persists and splices user_intent delta on IRC wake without breaking prefix monotonicity or duplicating across turns", async () => {
		const sessions = hostSessions();
		try {
			const ws = await workspace({ "PROMPT-INJECT-intent.md": spec("target: *\nname: intent", "{{user_intent}}") }, [
				userPrompt("initial goal"),
			]);
			const baselineLeaf = ws.rootSession.getLeafId();
			if (baselineLeaf === null) throw new Error("missing baseline leaf");
			registerRoot(ws.rootSession);

			const subSm = SessionManager.inMemory(ws.cwd);
			const subSession = sessions.create({ agentId: "Mentor-1", sessionManager: subSm });
			AgentRegistry.global().register({
				id: "Mentor-1",
				displayName: "Mentor-1",
				kind: "sub",
				parentId: "Main",
				status: "running",
				session: subSession,
			});

			const mentor = await start(ws.cwd, { ...WORKER, id: "Mentor-1", name: "mentor:default" }, subSm);
			const turn1Msg: UserMessage = { role: "user", content: "review plan", timestamp: 1700 };
			const turn1 = (await mentor.context([turn1Msg])) as { messages: AgentMessage[] };
			expect(turn1.messages.length).toBe(2);
			const initialHead = turn1.messages[0];
			expect(JSON.stringify(initialHead)).toContain("initial goal");

			const reply1 = assistantToolCall("m-1", "noop", {}, 1701);
			subSession.agent.appendMessage(turn1Msg);
			subSession.sessionManager.appendMessage(turn1Msg);
			subSession.agent.appendMessage(reply1);
			subSession.sessionManager.appendMessage(reply1);

			ws.rootSession.appendMessage(userPrompt("new main requirement"));
			await ws.rootSession.flush();

			const irc1: AgentMessage = {
				role: "custom",
				customType: "irc:incoming",
				content: "follow up via irc",
				display: true,
				attribution: "agent",
				timestamp: 1702,
			};
			const turn2 = (await mentor.context([...subSession.agent.state.messages, irc1])) as { messages: AgentMessage[] };
			expect(turn2.messages[0]).toEqual(initialHead);
			expect(turn2.messages.length).toBe(5);
			expect(turn2.messages[1]).toEqual(turn1Msg);
			expect(turn2.messages[2]).toEqual(reply1);
			const deltaMsg = turn2.messages[3];
			expect(deltaMsg).toMatchObject({ role: "custom", customType: USER_INTENT_SOURCE });
			if (deltaMsg === undefined || deltaMsg.role !== "custom" || typeof deltaMsg.content !== "string") {
				throw new Error("expected custom string delta message");
			}
			expect(deltaMsg.content).toContain(`<system-reminder source="${USER_INTENT_SOURCE}">`);
			expect(deltaMsg.content).toContain("new main requirement");
			expect(turn2.messages[4]).toEqual(irc1);
			expect(subSession.agent.state.messages.at(-1)).toEqual(deltaMsg);

			const entryCountAfterStep1 = subSm.getEntries().length;
			const agentCountAfterStep1 = subSession.agent.state.messages.length;
			subSession.agent.appendMessage(irc1);
			subSession.sessionManager.appendCustomMessageEntry("irc:incoming", "follow up via irc", true, undefined, "agent", 1702);
			const toolCallReply = assistantToolCall("m-2", "read", { path: "a.ts" }, 1703);
			const toolRes: ToolResultMessage = {
				role: "toolResult",
				toolCallId: "m-2",
				toolName: "read",
				content: [{ type: "text", text: "ok" }],
				isError: false,
				timestamp: 1704,
			};
			subSession.agent.appendMessage(toolCallReply);
			subSession.sessionManager.appendMessage(toolCallReply);
			subSession.agent.appendMessage(toolRes);
			subSession.sessionManager.appendMessage(toolRes);

			const turn2Step2 = (await mentor.context([turn1Msg, reply1, irc1, toolCallReply, toolRes])) as { messages: AgentMessage[] };
			expect(turn2Step2.messages.length).toBe(7);
			expect(turn2Step2.messages.slice(0, turn2.messages.length)).toEqual(turn2.messages);
			expect(turn2Step2.messages[5]).toEqual(toolCallReply);
			expect(turn2Step2.messages[6]).toEqual(toolRes);
			expect(subSm.getEntries().length).toBe(entryCountAfterStep1 + 3);
			expect(subSession.agent.state.messages.length).toBe(agentCountAfterStep1 + 3);

			const finalReply2 = assistantToolCall("m-2b", "noop", {}, 1705);
			subSession.agent.appendMessage(finalReply2);
			subSession.sessionManager.appendMessage(finalReply2);
			await mentor.agentEnd();

			const irc2: AgentMessage = {
				role: "custom",
				customType: "irc:incoming",
				content: "second follow up with no new intent",
				display: true,
				attribution: "agent",
				timestamp: 1706,
			};
			const turn3 = (await mentor.context([...subSession.agent.state.messages, irc2])) as { messages: AgentMessage[] };
			expect(turn3.messages.length).toBe(9);
			expect(turn3.messages.slice(0, turn2Step2.messages.length)).toEqual(turn2Step2.messages);
			expect(turn3.messages[7]).toEqual(finalReply2);
			expect(turn3.messages[8]).toEqual(irc2);
			expect(await mentor.beforeAgentStart()).toBeUndefined();

			subSession.agent.appendMessage(irc2);
			subSession.sessionManager.appendCustomMessageEntry(
				"irc:incoming",
				"second follow up with no new intent",
				true,
				undefined,
				"agent",
				1706,
			);
			const reply3 = assistantToolCall("m-3", "noop", {}, 1707);
			subSession.agent.appendMessage(reply3);
			subSession.sessionManager.appendMessage(reply3);

			ws.rootSession.branch(baselineLeaf);
			ws.rootSession.appendMessage(assistantToolCall("after-rewind", "read", { path: "README.md" }));
			await ws.rootSession.flush();

			const irc3: AgentMessage = {
				role: "custom",
				customType: "irc:incoming",
				content: "third follow up after rewind",
				display: true,
				attribution: "agent",
				timestamp: 1708,
			};
			const turn4 = (await mentor.context([...subSession.agent.state.messages, irc3])) as { messages: AgentMessage[] };
			expect(turn4.messages.slice(0, turn3.messages.length)).toEqual(turn3.messages);
			expect(JSON.stringify(turn4.messages[10])).toContain(`The earlier reminders from ${USER_INTENT_SOURCE} no longer apply.`);
			expect(turn4.messages[11]).toEqual(irc3);

			subSession.agent.appendMessage(irc3);
			subSession.sessionManager.appendCustomMessageEntry("irc:incoming", "third follow up after rewind", true, undefined, "agent", 1708);
			const reply4 = assistantToolCall("m-4", "noop", {}, 1709);
			subSession.agent.appendMessage(reply4);
			subSession.sessionManager.appendMessage(reply4);
			await mentor.agentEnd();

			ws.rootSession.appendMessage(userPrompt("second divergent requirement"));
			await ws.rootSession.flush();
			const irc4: AgentMessage = {
				role: "custom",
				customType: "irc:incoming",
				content: "fourth follow up with new intent",
				display: true,
				attribution: "agent",
				timestamp: 1710,
			};
			const turn5 = (await mentor.context([...subSession.agent.state.messages, irc4])) as { messages: AgentMessage[] };
			expect(turn5.messages.slice(0, turn4.messages.length)).toEqual(turn4.messages);
			expect(JSON.stringify(turn5.messages[13])).toContain("second divergent requirement");
			subSession.agent.appendMessage(irc4);
			subSession.sessionManager.appendCustomMessageEntry(
				"irc:incoming",
				"fourth follow up with new intent",
				true,
				undefined,
				"agent",
				1710,
			);
			const reply5 = assistantToolCall("m-5", "noop", {}, 1711);
			subSession.agent.appendMessage(reply5);
			subSession.sessionManager.appendMessage(reply5);
			await mentor.agentEnd();

			ws.rootSession.branch(baselineLeaf);
			ws.rootSession.appendMessage(assistantToolCall("after-second-rewind", "read", { path: "README.md" }));
			await ws.rootSession.flush();
			const irc5: AgentMessage = {
				role: "custom",
				customType: "irc:incoming",
				content: "fifth follow up after second rewind",
				display: true,
				attribution: "agent",
				timestamp: 1712,
			};
			const turn6 = (await mentor.context([...subSession.agent.state.messages, irc5])) as { messages: AgentMessage[] };
			expect(turn6.messages.slice(0, turn5.messages.length)).toEqual(turn5.messages);
			const secondRetraction = turn6.messages[16];
			if (secondRetraction === undefined || secondRetraction.role !== "custom" || typeof secondRetraction.content !== "string") {
				throw new Error("expected second retraction custom message");
			}
			expect(secondRetraction.content).toContain(`The earlier reminders from ${USER_INTENT_SOURCE} no longer apply.`);
			expect(turn6.messages[17]).toEqual(irc5);
		} finally {
			await sessions.disposeAll();
			sessions.close();
		}
	});

	test("does not duplicate or re-persist user_intent deltas already staged by before_agent_start or tool_result before persistence settles", async () => {
		const sessions = hostSessions();
		try {
			const ws = await workspace({ "PROMPT-INJECT-intent.md": spec("target: *\nname: intent", "{{user_intent}}") }, [
				userPrompt("initial goal"),
			]);
			registerRoot(ws.rootSession);

			const subSm = SessionManager.inMemory(ws.cwd);
			const subSession = sessions.create({ agentId: "Worker-Dedup", sessionManager: subSm });
			AgentRegistry.global().register({
				id: "Worker-Dedup",
				displayName: "Worker-Dedup",
				kind: "sub",
				parentId: "Main",
				status: "running",
				session: subSession,
			});

			const worker = await start(ws.cwd, { ...WORKER, id: "Worker-Dedup", name: "osm-worker" }, subSm);
			const turn1Msg: UserMessage = { role: "user", content: "start", timestamp: 1800 };
			await worker.context([turn1Msg]);
			const reply1 = assistantToolCall("w-1", "noop", {}, 1801);
			subSession.agent.appendMessage(turn1Msg);
			subSession.sessionManager.appendMessage(turn1Msg);
			subSession.agent.appendMessage(reply1);
			subSession.sessionManager.appendMessage(reply1);

			ws.rootSession.appendMessage(userPrompt("requirement from before_agent_start"));
			await ws.rootSession.flush();

			const beforeStartResult = (await worker.beforeAgentStart()) as
				| { message?: { customType: string; content: string; display: boolean; attribution: "agent" } }
				| undefined;
			if (!beforeStartResult?.message) throw new Error("expected before_agent_start delta");
			const stagedBeforeStart: AgentMessage = {
				role: "custom",
				customType: beforeStartResult.message.customType,
				content: beforeStartResult.message.content,
				display: beforeStartResult.message.display,
				attribution: beforeStartResult.message.attribution,
				timestamp: 1802,
			};
			const nextPrompt: UserMessage = { role: "user", content: "continue", timestamp: 1803 };

			const entriesBefore = subSm.getEntries().length;
			const agentMsgsBefore = subSession.agent.state.messages.length;
			const ctxAfterBeforeStart = (await worker.context([...subSession.agent.state.messages, stagedBeforeStart, nextPrompt])) as {
				messages: AgentMessage[];
			};
			expect(subSm.getEntries().length).toBe(entriesBefore);
			expect(subSession.agent.state.messages.length).toBe(agentMsgsBefore);
			const beforeStartMatches = ctxAfterBeforeStart.messages.filter((m) => m.role === "custom" && m.customType === USER_INTENT_SOURCE);
			expect(beforeStartMatches.length).toBe(1);

			subSession.agent.appendMessage(stagedBeforeStart);
			subSession.sessionManager.appendCustomMessageEntry(
				stagedBeforeStart.customType,
				stagedBeforeStart.content,
				stagedBeforeStart.display,
				undefined,
				stagedBeforeStart.attribution,
				stagedBeforeStart.timestamp,
			);
			subSession.agent.appendMessage(nextPrompt);
			subSession.sessionManager.appendMessage(nextPrompt);
			await worker.turnStart();

			ws.rootSession.appendMessage(userPrompt("requirement from tool_result"));
			await ws.rootSession.flush();
			const toolDelta = (await worker.toolResult()) as { additionalContext?: string } | undefined;
			if (!toolDelta?.additionalContext) throw new Error("expected tool_result additionalContext");
			const stagedToolContext: AgentMessage = {
				role: "developer",
				content: [{ type: "text", text: toolDelta.additionalContext }],
				attribution: "agent",
				timestamp: 1804,
			};

			const entriesBeforeToolCtx = subSm.getEntries().length;
			const agentMsgsBeforeToolCtx = subSession.agent.state.messages.length;
			const ctxAfterTool = (await worker.context([...subSession.agent.state.messages, stagedToolContext])) as {
				messages: AgentMessage[];
			};
			expect(subSm.getEntries().length).toBe(entriesBeforeToolCtx);
			expect(subSession.agent.state.messages.length).toBe(agentMsgsBeforeToolCtx);
			const toolMatches = ctxAfterTool.messages.filter(
				(m) =>
					m.role === "custom" &&
					m.customType === USER_INTENT_SOURCE &&
					typeof m.content === "string" &&
					m.content.includes("requirement from tool_result"),
			);
			expect(toolMatches.length).toBe(0);
		} finally {
			await sessions.disposeAll();
			sessions.close();
		}
	});

	test("invalid specs are skipped with one warning each, disabled specs silently, and valid ones still apply", async () => {
		const ws = await workspace(
			{
				"PROMPT-INJECT-no-target.md": spec("name: x", "body"),
				"PROMPT-INJECT-empty.md": spec("target: *", "   "),
				"PROMPT-INJECT-bad-placeholder.md": spec("target: *", "{{user_prompt[x]}}"),
				"PROMPT-INJECT-no-frontmatter.md": "target: *\nbody\n",
				"PROMPT-INJECT-off.md": spec("target: *\nenabled: false", "never"),
				"PROMPT-INJECT-ok.md": spec("target: *", "ok"),
			},
			[userPrompt("p")],
		);
		registerRoot(ws.rootSession);
		const worker = await start(ws.cwd);
		expect(worker.warnings().map((message) => message.replace(/skipping .*PROMPT-INJECT-/, "skipping PROMPT-INJECT-"))).toEqual([
			'user-prompt-inject: skipping PROMPT-INJECT-bad-placeholder.md: unsupported placeholder "{{user_prompt[x]}}" (use user_prompt[i], user_prompt[a:b] where b may be e, ask_answers, or user_intent)',
			"user-prompt-inject: skipping PROMPT-INJECT-empty.md: empty body",
			"user-prompt-inject: skipping PROMPT-INJECT-no-frontmatter.md: missing frontmatter",
			"user-prompt-inject: skipping PROMPT-INJECT-no-target.md: missing target",
		]);
		expect(await worker.context()).toEqual({
			messages: [developer('<user-prompt-inject name="ok">\nok\n</user-prompt-inject>'), ...CONVERSATION],
		});
	});

	test("across turns the block stays byte-identical until the root receives a new prompt, then follows the root's live branch", async () => {
		const ws = await workspace({ "PROMPT-INJECT-all.md": spec("target: *\nname: all", "{{user_prompt[0:e]}}") }, [userPrompt("first")]);
		registerRoot(ws.rootSession);
		const worker = await start(ws.cwd);
		const block = (...prompts: string[]) =>
			developer(
				`<user-prompt-inject name="all">\n${prompts.map((text, index) => `<user_prompt index="${index}">\n${text}\n</user_prompt>`).join("\n")}\n</user-prompt-inject>`,
			);
		const turnOne = await worker.context();
		expect(await worker.context()).toEqual(turnOne);
		expect(turnOne).toEqual({ messages: [block("first"), ...CONVERSATION] });

		const forkPoint = ws.rootSession.getLeafId();
		ws.rootSession.appendMessage(userPrompt("second"));
		ws.rootSession.appendMessage(assistantToolCall("root-2", "read", { path: "a.ts" }));
		await ws.rootSession.flush();
		expect(await worker.context()).toEqual({ messages: [block("first", "second"), ...CONVERSATION] });

		if (forkPoint === null) throw new Error("root has no leaf");
		ws.rootSession.branch(forkPoint);
		ws.rootSession.appendMessage(userPrompt("second, reworded"));
		await ws.rootSession.flush();
		expect(await worker.context()).toEqual({ messages: [block("first", "second, reworded"), ...CONVERSATION] });

		const longer: AgentMessage[] = [...CONVERSATION, { role: "user", content: "third turn", timestamp: 1702 }];
		expect(await worker.context(longer)).toEqual({ messages: [block("first", "second, reworded"), ...longer] });
	});

	test("a nested subagent reaches the root through its parent chain", async () => {
		const ws = await workspace({ "PROMPT-INJECT-all.md": spec("target: *\nname: all", "{{user_prompt[-1]}}") }, [userPrompt("root ask")]);
		registerRoot(ws.rootSession);
		AgentRegistry.global().register({
			id: "Worker-1",
			displayName: "Worker-1",
			kind: "sub",
			parentId: "Main",
			status: "running",
			session: null,
		});
		const nested = await start(ws.cwd, { kind: "sub", id: "Worker-1.Leaf", name: "osm-leaf", depth: 2, parentId: "Worker-1" });
		expect(await nested.context()).toEqual({
			messages: [developer('<user-prompt-inject name="all">\nroot ask\n</user-prompt-inject>'), ...CONVERSATION],
		});
	});

	test("an unreachable root injects nothing and warns once per distinct reason", async () => {
		const ws = await workspace({ "PROMPT-INJECT-all.md": spec("target: *", "x") }, [userPrompt("p")]);
		const orphan = await start(ws.cwd, { ...WORKER, parentId: "Ghost" });
		expect(await orphan.context()).toBeUndefined();
		expect(await orphan.context()).toBeUndefined();
		registerRoot(null);
		const detached = await start(ws.cwd);
		expect(await detached.context()).toBeUndefined();
		AgentRegistry.global().register({ id: "A", displayName: "A", kind: "sub", parentId: "B", status: "running", session: null });
		AgentRegistry.global().register({ id: "B", displayName: "B", kind: "sub", parentId: "A", status: "running", session: null });
		const looped = await start(ws.cwd, { ...WORKER, parentId: "A" });
		expect(await looped.context()).toBeUndefined();
		expect([...orphan.warnings(), ...detached.warnings(), ...looped.warnings()]).toEqual([
			"user-prompt-inject: Worker-1: ancestor Ghost not in registry; not injecting",
			"user-prompt-inject: Worker-1: root Main has no live session; not injecting",
			"user-prompt-inject: Worker-1: parent cycle at A; not injecting",
		]);
	});

	test("the block name comes from the file label or the name field, escaped for the tag", async () => {
		const ws = await workspace(
			{
				"PROMPT-INJECT-from-label.md": spec("target: *", "a"),
				"PROMPT-INJECT-z.md": spec('target: *\nname: "<b> & \\"c\\""', "b"),
			},
			[userPrompt("p")],
		);
		registerRoot(ws.rootSession);
		const worker = await start(ws.cwd);
		expect(await worker.context()).toEqual({
			messages: [
				developer(
					'<user-prompt-inject name="from-label">\na\n</user-prompt-inject>\n\n<user-prompt-inject name="&lt;b&gt; &amp; \\&quot;c\\&quot;">\nb\n</user-prompt-inject>',
				),
				...CONVERSATION,
			],
		});
	});
});
