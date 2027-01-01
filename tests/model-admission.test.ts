import { afterEach, describe, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { BeforeSubagentSpawnEvent } from "@oh-my-pi/pi-coding-agent";
import { loadBundledAgents } from "@oh-my-pi/pi-coding-agent/task/agents";
import { discoverAgents } from "@oh-my-pi/pi-coding-agent/task/discovery";
import { INTERNAL_ROOT } from "../extensions/_shared/internal-root.ts";
import { completionRefusal, routeSpawn } from "../extensions/_shared/model-admission.ts";
import {
	type Booted,
	type Config,
	configured,
	first,
	LISTED,
	openWorld,
	SPARE,
	THINKER,
	UNLISTED,
	type World,
	type WorldOptions,
	without,
} from "./boundary-host.ts";

const worlds: World[] = [];
afterEach(async () => {
	for (const world of worlds.splice(0)) await world.close();
});

type Swarm = { readonly world: World; readonly main: Booted; readonly orchestrator: Booted };

async function swarmWorld(task: Config = {}, options: WorldOptions = {}): Promise<Swarm> {
	const world = await openWorld(configured([LISTED], task), options);
	worlds.push(world);
	const main = await world.main();
	return { world, main, orchestrator: await world.child(main, { id: "Swarm", name: "swarm:orchestrator", parentId: "Main", depth: 1 }) };
}

const spawn = (agent: string, patterns: string[]): BeforeSubagentSpawnEvent => ({
	type: "before_subagent_spawn",
	agent,
	invocationKind: "task",
	patterns,
	spawnKey: "Child",
	parentToolCallId: "call",
	itemIndex: 0,
});

describe("subagents of a swarm run only on listed models", () => {
	test("unlisted patterns are dropped, and a spawn with none left is refused naming the model and the setting", async () => {
		const { runner } = (await swarmWorld()).orchestrator;
		expect(await runner.emitBeforeSubagentSpawn(spawn("task:low", [LISTED]))).toBeUndefined();
		expect(await runner.emitBeforeSubagentSpawn(spawn("task:low", [UNLISTED, `${LISTED}:high`]))).toMatchObject({
			model: [`${LISTED}:high`],
		});
		const refused = await runner.emitBeforeSubagentSpawn(spawn("task:mid", [SPARE]));
		expect(refused?.block).toBe(true);
		expect(refused?.reason).toContain(SPARE);
		expect(refused?.reason).toContain("`task.perCallModelAllow`");
		expect(refused?.reason).toContain('`task.agentModelOverrides["task:mid"]`');
	});

	test("a model the plugin itself picks for task:readonly passes the same check", async () => {
		const { orchestrator } = await swarmWorld({ agentModelOverrides: { "task:low": SPARE } });
		const refused = await orchestrator.runner.emitBeforeSubagentSpawn(spawn("task:readonly", [LISTED]));
		expect(refused?.block).toBe(true);
		expect(refused?.reason).toContain(SPARE);
	});

	test.each([
		["swarm before role-guard", (entries: readonly string[]) => entries],
		["role-guard before swarm", first("role-guard")],
	] as const)("task:readonly takes task:low's listed model inside a swarm and is left alone outside it (%s)", async (_order, arrange) => {
		const { world, main, orchestrator } = await swarmWorld({ agentModelOverrides: { "task:low": LISTED } }, { arrange });
		expect(await orchestrator.runner.emitBeforeSubagentSpawn(spawn("task:readonly", [SPARE]))).toEqual({
			model: LISTED,
			note: "task:readonly runs on the model set for task:low",
		});
		const native = await world.child(main, { id: "Native", name: "task", parentId: "Main", depth: 1 });
		for (const { runner } of [main, native]) {
			expect(await runner.emitBeforeSubagentSpawn(spawn("task:readonly", [SPARE]))).toBeUndefined();
		}
	});

	test("disabling the role-guard module leaves the spawn filter, the nesting rule and the request check in place", async () => {
		const { world, orchestrator } = await swarmWorld({}, { arrange: without("role-guard") });
		expect((await orchestrator.runner.emitBeforeSubagentSpawn(spawn("task:mid", [SPARE])))?.block).toBe(true);
		expect((await orchestrator.runner.emitBeforeSubagentSpawn(spawn("swarm:orchestrator", [LISTED])))?.block).toBe(true);
		await orchestrator.session.prompt("GUARDED-TURN");
		expect(JSON.stringify(world.requests)).not.toContain("GUARDED-TURN");
	});

	test("a spawn flow or fork_task already sent to a listed model is not judged by the patterns it replaced", async () => {
		const { runner, session } = (await swarmWorld()).orchestrator;
		const replaced = spawn("task:mid", [SPARE]);
		expect(routeSpawn(session, replaced, LISTED)).toEqual({ model: LISTED });
		expect(await runner.emitBeforeSubagentSpawn(replaced)).toBeUndefined();
		expect(routeSpawn(session, spawn("task:mid", [LISTED]), "@task-mid")?.block).toBe(true);
	});

	test("main's native spawns keep any model; only the orchestrator it starts must be listed", async () => {
		const { world, main } = await swarmWorld();
		const native = await world.child(main, { id: "Native", name: "task", parentId: "Main", depth: 1 });
		for (const { runner } of [main, native]) {
			for (const agent of ["task", "reviewer", "task:mid"]) {
				expect(await runner.emitBeforeSubagentSpawn(spawn(agent, [UNLISTED]))).toBeUndefined();
			}
		}
		expect((await main.runner.emitBeforeSubagentSpawn(spawn("swarm:orchestrator", [UNLISTED])))?.block).toBe(true);
		expect(await main.runner.emitBeforeSubagentSpawn(spawn("swarm:orchestrator", [LISTED]))).toBeUndefined();
	});

	test("only main starts an orchestrator", async () => {
		const { orchestrator } = await swarmWorld();
		const refused = await orchestrator.runner.emitBeforeSubagentSpawn(spawn("swarm:orchestrator", [LISTED]));
		expect(refused?.reason).toContain("started only by the main agent's `subagent_swarm` tool");
	});
});

describe("every request of a swarm session goes to a listed model", () => {
	const modelsAsked = (world: World, text: string): readonly string[] =>
		world.requests.filter((request) => JSON.stringify(request.messages).includes(text)).map((request) => request.model);

	test("a session on an unlisted model sends nothing until it is switched to a listed one", async () => {
		const { world, orchestrator } = await swarmWorld();
		const { session } = orchestrator;
		await session.prompt("FIRST-TURN");
		expect(modelsAsked(world, "FIRST-TURN")).toEqual([]);
		const last = session.messages.findLast((message) => message.role === "assistant");
		expect(last?.role === "assistant" ? last.errorMessage : undefined).toContain(`${UNLISTED} is not in \`task.perCallModelAllow\``);

		const listed = session.modelRegistry.find("pool", "listed");
		if (listed === undefined) throw new Error("the listed model is not registered");
		await session.setModel(listed);
		await session.prompt("SECOND-TURN");
		expect(new Set(modelsAsked(world, "SECOND-TURN"))).toEqual(new Set(["listed"]));
	});

	test("main and the children of its own task talk to any model", async () => {
		const { world, main } = await swarmWorld();
		const native = await world.child(main, { id: "Native", name: "task", parentId: "Main", depth: 1 });
		await main.session.prompt("MAIN-TURN");
		await native.session.prompt("NATIVE-TURN");
		expect(modelsAsked(world, "MAIN-TURN")).toContain("unlisted");
		expect(modelsAsked(world, "NATIVE-TURN")).toContain("unlisted");
	});

	test("completion() is checked against the model its role resolves to", async () => {
		const { session } = (await swarmWorld()).orchestrator;
		expect(completionRefusal(session, "@task-low")).toBeUndefined();
		expect(completionRefusal(session, "@task-mid")).toContain(SPARE);
		expect(completionRefusal(session, undefined)).toContain(UNLISTED);
	});
});

describe("an entry with an effort admits its model only at that effort", () => {
	async function limited(effort: ThinkingLevel) {
		const world = await openWorld(configured([LISTED, `${THINKER}:low`]));
		worlds.push(world);
		const main = await world.main();
		const orchestrator = await world.child(main, {
			id: "Swarm",
			name: "swarm:orchestrator",
			parentId: "Main",
			depth: 1,
			model: "thinker",
			effort,
		});
		return { world, orchestrator };
	}

	test("a spawn keeps the listed effort, drops another one, and is refused when nothing is left", async () => {
		const { runner } = (await limited(ThinkingLevel.Low)).orchestrator;
		expect(await runner.emitBeforeSubagentSpawn(spawn("task:mid", [`${THINKER}:low`]))).toBeUndefined();
		expect(await runner.emitBeforeSubagentSpawn(spawn("task:mid", [THINKER]))).toBeUndefined();
		expect(await runner.emitBeforeSubagentSpawn(spawn("task:mid", [`${THINKER}:high`, LISTED]))).toMatchObject({ model: [LISTED] });
		const refused = await runner.emitBeforeSubagentSpawn(spawn("task:mid", [`${THINKER}:high`]));
		expect(refused?.block).toBe(true);
		expect(refused?.reason).toContain(`${THINKER} at high effort (listed only at low)`);
	});

	test("a request is sent at the listed effort and refused at another one", async () => {
		const low = await limited(ThinkingLevel.Low);
		await low.orchestrator.session.prompt("LOW-TURN");
		expect(JSON.stringify(low.world.requests)).toContain("LOW-TURN");

		const high = await limited(ThinkingLevel.High);
		await high.orchestrator.session.prompt("HIGH-TURN");
		expect(JSON.stringify(high.world.requests)).not.toContain("HIGH-TURN");
		const last = high.orchestrator.session.messages.findLast((message) => message.role === "assistant");
		expect(last?.role === "assistant" ? last.errorMessage : undefined).toContain(`${THINKER} at high effort (listed only at low)`);
	});

	test("completion() is held to the effort its role asks for", async () => {
		const { session } = (await limited(ThinkingLevel.Low)).orchestrator;
		expect(completionRefusal(session, "@task-high")).toBeUndefined();
		expect(completionRefusal(session, "@task-high:high")).toContain(`${THINKER} at high effort`);
		expect(completionRefusal(session, "default")).toContain(`${THINKER} at its default effort`);
	});
});

test("no plugin definition takes the name of an agent omp ships", async () => {
	const root = join(INTERNAL_ROOT, "agents");
	const { agents } = await discoverAgents("/", "/nonexistent", {
		explicit: [INTERNAL_ROOT],
		configured: [],
		configuredLevel: "user",
		mode: "explicit-only",
	});
	const own = agents.filter(({ filePath }) => filePath?.startsWith(root)).map(({ name }) => name);
	expect(own).toHaveLength(readdirSync(root).filter((file) => file.endsWith(".md")).length);
	const shipped = loadBundledAgents().map(({ name }) => name);
	expect(shipped).toContain("reviewer");
	expect(own.filter((name) => shipped.includes(name))).toEqual([]);
});
