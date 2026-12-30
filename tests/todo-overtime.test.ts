import { afterEach, describe, expect, test } from "bun:test";
import type { ExtensionAgentIdentity } from "@oh-my-pi/pi-coding-agent";
import { ExtensionRuntime } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { installTodoOvertime } from "../extensions/todo-overtime/index.ts";
import { overtimeNotice, spanQuery } from "../extensions/todo-overtime/notice.ts";
import { stubExtensionContext } from "../omomp-shared/host-stub.ts";
import { reportTodoOvertime, type TodoOvertime } from "../omomp-shared/todo-overtime.ts";
import { type LoadedExtension, loadExtension, stubSessionHandle } from "./extension-harness.ts";

type Sent = { readonly content: unknown; readonly options: unknown };

const opened: (() => Promise<unknown>)[] = [];
afterEach(async () => {
	for (const close of opened.splice(0)) await close();
	AgentRegistry.resetGlobalForTests();
});

async function agentSession(
	id: string,
	parentId: string | undefined,
	options: { readonly fails?: boolean } = {},
): Promise<{ readonly loaded: LoadedExtension; readonly sent: Sent[] }> {
	const kind = parentId === undefined ? "main" : "sub";
	const parent = parentId === undefined ? {} : { parentId };
	AgentRegistry.global().register({
		id,
		displayName: id,
		kind,
		status: "running",
		session: stubSessionHandle({ instanceKey: `0:${id}` }),
		...parent,
	});
	const sent: Sent[] = [];
	const runtime = new ExtensionRuntime();
	runtime.getAllTools = () => [];
	runtime.sendMessage = (...args: unknown[]) => {
		if (options.fails === true) throw new Error("session is gone");
		const [message, sendOptions] = args;
		sent.push({ content: Reflect.get(Object(message), "content"), options: sendOptions });
	};
	const agent: ExtensionAgentIdentity =
		parentId === undefined ? { kind: "main", id, name: "main", depth: 0 } : { kind: "sub", id, name: "task:low", depth: 1, parentId };
	const loaded = await loadExtension(installTodoOvertime, { runtime });
	const ctx = stubExtensionContext({ agent, sessionManager: SessionManager.inMemory("/tmp") });
	await loaded.emit({ type: "session_start" }, ctx);
	opened.push(() => loaded.emit({ type: "session_shutdown" }, ctx));
	return { loaded, sent };
}

const overtimeOf = (agentId: string, over: Partial<TodoOvertime> = {}): TodoOvertime => ({
	agentId,
	phase: "Build",
	title: "Wire it",
	estimatedMinutes: 5,
	elapsedMs: 10 * 60_000,
	notice: 2,
	overrun: 1,
	spans: [{ start: "a1", end: null }],
	...over,
});

describe("todo overtime delivery", () => {
	test("reaches the direct parent's own session and nobody above it", async () => {
		const main = await agentSession("Main", undefined);
		const middle = await agentSession("Boss", "Main");
		const worker = await agentSession("Boss.Worker", "Boss");
		expect(await reportTodoOvertime(worker.loaded.events, overtimeOf("Boss.Worker"))).toBe("delivered");
		expect(middle.sent).toHaveLength(1);
		expect(middle.sent[0]?.options).toEqual({ deliverAs: "aside", triggerTurn: true });
		expect(String(middle.sent[0]?.content)).toStartWith("Overtime monitor: subagent Boss.Worker (task:low)");
		expect(main.sent).toEqual([]);
		expect(worker.sent).toEqual([]);
	});

	test("is undelivered for another agent's report, or when the parent has no session", async () => {
		const main = await agentSession("Main", undefined);
		const worker = await agentSession("Worker", "Main");
		expect(await reportTodoOvertime(worker.loaded.events, overtimeOf("Sibling"))).toBe("undelivered");
		const orphan = await agentSession("Orphan", "Gone");
		expect(await reportTodoOvertime(orphan.loaded.events, overtimeOf("Orphan"))).toBe("undelivered");
		expect(main.sent).toEqual([]);
	});

	test("is undelivered when the parent's session refuses the notice", async () => {
		await agentSession("Main", undefined, { fails: true });
		const worker = await agentSession("Worker", "Main");
		expect(await reportTodoOvertime(worker.loaded.events, overtimeOf("Worker"))).toBe("undelivered");
	}, 10_000);
});

describe("the notice", () => {
	const notice = { overtime: overtimeOf("Worker"), agentName: "task:mid", sessionFile: "/s/Worker.jsonl" };

	test("states the facts and carries a ready query over the item's spans", () => {
		const text = overtimeNotice(notice, true);
		expect(text).toContain("Estimated 5 min, spent 10 min; notice #2 for this item, 1 item(s) overrun in a row.");
		expect(text).toContain(`session_query(${JSON.stringify({ sids: ["/s/Worker.jsonl"], query: spanQuery(notice.overtime.spans) })})`);
		expect(text).toContain("read todo://Worker");
		expect(text).toContain("write proc://Worker/kill");
	});

	test("offers swarm_message for an orchestrator, whose agent:// inbox the main agent may not write to", () => {
		const text = overtimeNotice({ ...notice, agentName: "swarm:orchestrator" }, true);
		expect(text).toContain("send swarm_message to Worker");
		expect(text).not.toContain("write agent://Worker");
	});

	test("points at the transcript when the parent has no session_query, or nothing to index", () => {
		for (const text of [
			overtimeNotice(notice, false),
			overtimeNotice({ ...notice, sessionFile: null }, true),
			overtimeNotice({ ...notice, overtime: overtimeOf("Worker", { spans: [] }) }, true),
		]) {
			expect(text).toContain("read history://Worker");
			expect(text).not.toContain("session_query");
		}
	});
});
