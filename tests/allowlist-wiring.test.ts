import { afterEach, describe, expect, test } from "bun:test";
import type { AgentSession, AgentToolResult } from "@oh-my-pi/pi-coding-agent";
import { type Booted, type Config, configured, LISTED, openWorld, SPARE, type World, type WorldOptions } from "./boundary-host.ts";
import type { WireRequest } from "./fork-task-host.ts";

const worlds: World[] = [];
afterEach(async () => {
	for (const world of worlds.splice(0)) await world.close();
});

type Setup = WorldOptions & { readonly roles?: Config; readonly model?: "listed" | "unlisted" };

async function swarm({ roles = {}, model = "listed", ...options }: Setup = {}) {
	const base = configured([LISTED]);
	const world = await openWorld({ ...base, modelRoles: { ...(base.modelRoles as Config), ...roles } }, options);
	worlds.push(world);
	const main = await world.main();
	const orchestrator = await world.child(main, { id: "Swarm", name: "swarm:orchestrator", parentId: "Main", depth: 1, model });
	return { world, main, orchestrator };
}

const mentions = ({ messages }: WireRequest, text: string): boolean => JSON.stringify(messages).includes(text);

const asked = (world: World, text: string): readonly string[] =>
	world.requests.filter((request) => mentions(request, text)).map(({ model }) => model);

async function until<T>(what: string, read: () => T | undefined | Promise<T | undefined>): Promise<T> {
	const deadline = Date.now() + 8_000;
	while (Date.now() < deadline) {
		const value = await read();
		if (value !== undefined) return value;
		await Bun.sleep(5);
	}
	throw new Error(`timed out waiting for ${what}`);
}

const textOf = ({ content }: AgentToolResult<unknown>): string => content.map((part) => (part.type === "text" ? part.text : "")).join("\n");

async function call(session: AgentSession, name: string, id: string, input: Record<string, unknown>): Promise<string> {
	const tool = session.getToolByName(name);
	if (tool === undefined) throw new Error(`the session has no ${name} tool`);
	return textOf(await tool.execute(id, input));
}

async function runFlow({ session }: Booted, code: string): Promise<string> {
	const started = await call(session, "flow", "flow-start", { op: "start", code });
	if (started.startsWith("refused:")) return started;
	const job = await until("the flow's job", () => session.asyncJobManager?.getAllJobs().find(({ label }) => label === "flow"));
	await job.promise;
	return call(session, "flow", "flow-status", { op: "status" });
}

const REFUSED = `${SPARE}, which is not in \`task.perCallModelAllow\``;

describe("completion() in a swarm session", () => {
	test("a flow file is held to the list before any eval cell has run, in top-level code too", async () => {
		const { world, orchestrator } = await swarm();
		const report = await runFlow(
			orchestrator,
			'await completion("FROM-A-FLOW", { model: "@task-mid" });\nfunction flow() {\n  return 1;\n}',
		);
		expect(report).toContain(REFUSED);
		expect(asked(world, "FROM-A-FLOW")).toEqual([]);
	});

	test("a listed model answers a flow file", async () => {
		const { world, orchestrator } = await swarm();
		await runFlow(
			orchestrator,
			'const answer = await completion("FROM-A-FLOW", { model: "@task-low" });\nfunction flow() {\n  return answer;\n}',
		);
		expect(asked(world, "FROM-A-FLOW")).toEqual(["listed"]);
	});

	test.each([
		["js", 'try { await completion("FROM-A-CELL", { model: "@task-mid" }); } catch (error) { console.log(error.message); }'],
		["py", 'try:\n    completion("FROM-A-CELL", model="@task-mid")\nexcept Exception as error:\n    print(error)'],
	])(
		"an eval cell is held to the list (%s)",
		async (language, code) => {
			const { world, orchestrator } = await swarm();
			expect(await call(orchestrator.session, "eval", "cell", { language, code })).toContain(REFUSED);
			expect(asked(world, "FROM-A-CELL")).toEqual([]);
		},
		30_000,
	);
});

describe("the plugin's own model calls", () => {
	test("the dispatch judge skips an unlisted role model", async () => {
		const { world, orchestrator } = await swarm({ roles: { "task-split-check": SPARE, "omp-subagent-ng": LISTED } });
		await orchestrator.runner.emitToolCall({
			type: "tool_call",
			toolName: "task",
			toolCallId: "dispatch",
			input: { context: "", tasks: [{ name: "Audit", agent: "task:low", task: "audit the JUDGED-ITEM", solutionSpace: "one fix" }] },
		});
		expect(asked(world, "JUDGED-ITEM")).toEqual(["listed"]);
	});

	test("the user-intent reconciler skips an unlisted role model", async () => {
		const { world, main } = await swarm({ roles: { "user-intent": SPARE, smol: LISTED } });
		await main.session.prompt(`INTENT-TURN ${"keep every ruling. ".repeat(100)}`);
		await until("the reconciler", () => (asked(world, "INTENT-TURN").includes("listed") ? true : undefined));
		expect(asked(world, "INTENT-TURN")).not.toContain("spare");
	});

	test("the knowledge harvest waits until its session runs on a listed model", async () => {
		const { world, orchestrator } = await swarm({ model: "unlisted" });
		await runFlow(orchestrator, "function flow() {\n  return 1;\n}");
		const { runner, session } = orchestrator;
		await runner.emit({ type: "agent_end", messages: [] });
		await Bun.sleep(50);
		expect(asked(world, "knowledge harvest")).toEqual([]);
		const listed = session.modelRegistry.find("pool", "listed");
		if (listed === undefined) throw new Error("the listed model is not registered");
		await session.setModel(listed);
		await until("the harvest", async () => {
			await runner.emit({ type: "agent_end", messages: [] });
			return asked(world, "knowledge harvest").length > 0 ? true : undefined;
		});
		expect(new Set(asked(world, "knowledge harvest"))).toEqual(new Set(["listed"]));
	});

	test("the conflict check asks nothing of an orchestrator on an unlisted model", async () => {
		const { world, main } = await swarm({ model: "unlisted" });
		const jobs = main.session.asyncJobManager;
		if (jobs === undefined) throw new Error("the main session has no job manager");
		const running = Promise.withResolvers<string>();
		jobs.register("task", "Swarm run", () => running.promise, { id: "Swarm", ownerId: "Main", agentId: "Swarm" });
		const started = await call(main.session, "subagent_swarm", "second", {
			goal: "Review PR 20",
			request: "review it",
			deliverable: "a comment",
			aspects: ["diff"],
			difficulty: "routine",
			stakes: "explore",
			surface: "one PR",
			verify: "none",
			changes: "none",
		});
		running.resolve("done");
		expect(started).toContain("could not answer the conflict check");
		expect(started).toContain("is not in `task.perCallModelAllow`");
		expect(asked(world, "Side-channel conflict check")).toEqual([]);
	});
});

describe("models that flow and fork_task choose", () => {
	const NOT_STARTED = `was not started: it would run on ${REFUSED}`;

	test("a flow's agent call on an unlisted model fails before the subagent starts", async () => {
		const { orchestrator } = await swarm();
		const report = await runFlow(
			orchestrator,
			'const work = agent("flow:worker", "Do the work.", { model: "@task-mid" });\nfunction flow() {\n  return work();\n}',
		);
		expect(report).toContain(NOT_STARTED);
	});

	test("a fork bound to an unlisted model fails before the subagent starts", async () => {
		const { world, orchestrator } = await swarm({
			reply: (request) =>
				mentions(request, "FORK-NOW") && !mentions(request, "call_fork")
					? {
							kind: "call",
							id: "call_fork",
							name: "fork_task",
							input: { context: "c", tasks: [{ name: "Alpha", from: "self", agent: "task:mid", task: "do work" }] },
						}
					: { kind: "text", text: "ok" },
		});
		await orchestrator.session.prompt("FORK-NOW");
		const job = orchestrator.session.asyncJobManager?.getAllJobs().find(({ id }) => id === "Alpha");
		await job?.promise;
		expect(`${job?.resultText}\n${job?.errorText}`).toContain(NOT_STARTED);
		expect(world.requests.map(({ model }) => model)).not.toContain("spare");
	});
});
