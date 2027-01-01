import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionFactory, ToolCallEvent } from "@oh-my-pi/pi-coding-agent";
import type { EffectiveExtensionRoots } from "@oh-my-pi/pi-coding-agent/capability/types";
import { discoverAgents } from "@oh-my-pi/pi-coding-agent/task/discovery";
import { INTERNAL_ROOT } from "../extensions/_shared/internal-root.ts";
import { COMPACT_REGISTRY_SYMBOL, getSharedCompactCoordinator } from "../omomp-shared/compact-handoff.ts";
import { clearToolTopics, listToolTopics } from "../omomp-shared/internal-url.ts";
import manifest from "../package.json";
import {
	type Booted,
	type Config,
	configured,
	LISTED,
	OPEN,
	openWorld,
	SIGNED_OUT,
	SPARE,
	THINKER,
	UNGRANTED,
	type World,
} from "./boundary-host.ts";

const language = process.env.OMOMP_LANG;
beforeAll(() => {
	process.env.OMOMP_LANG = "en";
});
afterAll(() => {
	if (language === undefined) delete process.env.OMOMP_LANG;
	else process.env.OMOMP_LANG = language;
});

const worlds: World[] = [];
afterEach(async () => {
	for (const opened of worlds.splice(0)) await opened.close();
});

async function world(config: Config, project?: Config): Promise<World> {
	const opened = await openWorld(config, project === undefined ? {} : { project });
	worlds.push(opened);
	return opened;
}

function forgetProcessState(): void {
	clearToolTopics();
	Reflect.deleteProperty(globalThis, COMPACT_REGISTRY_SYMBOL);
}

const evalCell = (code: string): ToolCallEvent => ({
	type: "tool_call",
	toolName: "eval",
	toolCallId: "cell",
	input: { language: "js", code },
});

const taskCall: ToolCallEvent = {
	type: "tool_call",
	toolName: "task",
	toolCallId: "call",
	input: { context: "", tasks: [{ task: "audit", solutionSpace: "one fix" }] },
};

const nestedTaskCall: ToolCallEvent = { ...taskCall, toolCallId: "nested", parentToolCallId: "cell" };

function limitBudget({ cwd }: World): void {
	const overrides = { settings: { "omp-subagent-ng": { "preflight.budget": 1 } } };
	writeFileSync(join(cwd, ".omp", "plugin-overrides.json"), JSON.stringify(overrides));
}

function expectNothingInjected({ plugin, session, toolsBefore }: Booted): void {
	expect(plugin).toHaveLength(manifest.omp.extensions.length);
	for (const extension of plugin) {
		expect([...extension.handlers].map(([event, handlers]) => [event, handlers.length])).toEqual([["session_start", 1]]);
		expect([...extension.tools.keys(), ...extension.commands.keys(), ...extension.messageRenderers.keys()]).toEqual([]);
	}
	expect(session.getEnabledToolNames()).toEqual([...toolsBefore]);
	expect(session.effectiveExtensionRoots.explicit).not.toContain(INTERNAL_ROOT);
	expect(listToolTopics(undefined, { includeHidden: true })).toEqual([]);
	expect(getSharedCompactCoordinator().listPluginIds()).toEqual([]);
}

type Closed = { readonly name: string; readonly config: Config; readonly project?: Config; readonly says: readonly string[] };

const CLOSED: readonly Closed[] = [
	{
		name: "task.perCallModel is off",
		config: configured([LISTED], { perCallModel: "off" }),
		says: ["- `task.perCallModel` is `off`; set it to `on`"],
	},
	{
		name: "task.perCallModel covers eval only",
		config: configured([LISTED], { perCallModel: "eval" }),
		says: ["- `task.perCallModel` is `eval`; set it to `on`"],
	},
	{
		name: "the project turns task.perCallModel off",
		config: OPEN,
		project: { task: { perCallModel: "off" } },
		says: ["this project's settings turn it to `off`"],
	},
	{ name: "the list is empty", config: configured([]), says: ["- `task.perCallModelAllow` is empty;"] },
	{
		name: "an entry names no known model",
		config: configured([LISTED, "pool/nope"]),
		says: ["- `task.perCallModelAllow` entry `pool/nope` names no chat model omp knows;"],
	},
	{
		name: "an entry carries a suffix that is no effort",
		config: configured([`${THINKER}:auto`]),
		says: [`- \`task.perCallModelAllow\` entry \`${THINKER}:auto\` `],
	},
	{
		name: "an entry is a role alias",
		config: configured([LISTED, "@task-low"]),
		says: ["- `task.perCallModelAllow` entry `@task-low` is not one exact `provider/model-id` or `provider/model-id:effort`;"],
	},
	{
		name: "no role grants an entry",
		config: configured([UNGRANTED]),
		says: [`- \`task.perCallModelAllow\` entry \`${UNGRANTED}\` is granted by nothing:`],
	},
	{
		name: "no entry's model is available",
		config: configured([SIGNED_OUT]),
		says: [`- \`task.perCallModelAllow\` entry \`${SIGNED_OUT}\` is not available now:`],
	},
	{
		name: "the project list excludes every entry",
		config: OPEN,
		project: { task: { perCallModelAllow: [SPARE] } },
		says: ["- this project's `task.perCallModelAllow` shares no entry with this machine's list"],
	},
	{
		name: "the project list allows a model only at another effort",
		config: configured([`${THINKER}:low`]),
		project: { task: { perCallModelAllow: [`${THINKER}:high`] } },
		says: ["- this project's `task.perCallModelAllow` shares no entry with this machine's list"],
	},
	{
		name: "several entries are bad for different reasons, beside an unavailable one that is not",
		config: configured([LISTED, "pool/nope", UNGRANTED, SIGNED_OUT]),
		says: ["`pool/nope` names no chat model", `\`${UNGRANTED}\` is granted by nothing`],
	},
];

describe("without a valid allowlist the plugin adds nothing to a session", () => {
	test.each([...CLOSED])("$name", async ({ config, project, says }) => {
		forgetProcessState();
		const opened = await world(config, project);
		const main = await opened.main();
		expectNothingInjected(main);
		expect(main.errors).toHaveLength(1);
		const text = main.errors[0]?.error ?? "";
		expect(text).toStartWith("omp-subagent-ng is not active: it needs a valid subagent model allowlist");
		for (const part of says) expect(text).toContain(part);
		expect(text.split("\n").filter((line) => line.startsWith("- "))).toHaveLength(says.length);

		const child = await opened.child(main, { id: "Native", name: "task", parentId: "Main", depth: 1 });
		expectNothingInjected(child);
		expect(child.errors).toEqual([]);
	});

	test("an interactive session shows the error once as a notice", async () => {
		const main = await (await world(configured([]))).main({ ui: true });
		expect(main.errors).toEqual([]);
		expect(main.notices.map(({ level }) => level)).toEqual(["error"]);
		expect(main.notices[0]?.text).toContain("`task.perCallModelAllow` is empty");
	});

	test("the eval cells an active plugin refuses or meters pass untouched", async () => {
		const opened = await world(configured([]));
		limitBudget(opened);
		const { runner } = await opened.main();
		expect(await runner.emitToolCall(evalCell('await agent("review");'))).toBeUndefined();
		expect(await runner.emitToolCall(evalCell("await tool.task({});"))).toBeUndefined();
		expect(await runner.emitToolCall(nestedTaskCall)).toBeUndefined();
	});
});

const OUTSIDE = { id: "Native", name: "task", parentId: "Main", depth: 1 } as const;
const ORCHESTRATOR = { id: "Swarm", name: "swarm:orchestrator", parentId: "Main", depth: 1 } as const;
const WORKER = { id: "Swarm.Worker", name: "task:low", parentId: "Swarm", depth: 2 } as const;
const INTERNAL_TOOLS = ["flow", "fork_task", "subagent_usage"];

const pluginTools = ({ plugin }: Booted): string[] => plugin.flatMap((extension) => [...extension.tools.keys()]).sort();

describe("with a valid allowlist each session gets its own part of the plugin", () => {
	test.each([
		["an unavailable entry beside an available one is ignored", [SIGNED_OUT, LISTED]],
		["an entry limited to one effort is valid", [`${THINKER}:low`]],
	])("%s", async (_name, allow) => {
		const main = await (await world(configured(allow))).main();
		expect(main.errors).toEqual([]);
		expect(pluginTools(main)).toEqual(["subagent_swarm", "swarm_message"]);
	});

	test("main gains the two swarm tools and keeps every tool it had, task included", async () => {
		const main = await (await world(OPEN)).main();
		expect(main.errors).toEqual([]);
		expect(pluginTools(main)).toEqual(["subagent_swarm", "swarm_message"]);
		expect(main.toolsBefore).toContain("task");
		expect(main.session.getEnabledToolNames().sort()).toEqual([...main.toolsBefore, "subagent_swarm", "swarm_message"].sort());
		expect(INTERNAL_TOOLS.filter((name) => main.session.getToolByName(name) !== undefined)).toEqual([]);
	});

	test("the internal tools reach an orchestrator and its descendants, never a child of main's own task", async () => {
		const opened = await world(OPEN);
		const main = await opened.main();
		const orchestrator = await opened.child(main, ORCHESTRATOR);
		const worker = await opened.child(orchestrator, WORKER);
		const native = await opened.child(main, OUTSIDE);
		expect([orchestrator, worker, native].flatMap(({ errors }) => errors)).toEqual([]);
		for (const inside of [orchestrator, worker]) {
			expect(pluginTools(inside)).toEqual(INTERNAL_TOOLS);
			expect(inside.session.getEnabledToolNames()).toEqual(expect.arrayContaining(["flow", "fork_task"]));
		}
		expect(pluginTools(native)).toEqual([]);
		expect(native.session.getEnabledToolNames()).toEqual([...native.toolsBefore]);
	});

	test("without depth for an orchestrator main gets one warning, no swarm tool, and keeps task", async () => {
		const main = await (await world(configured([LISTED], { maxRecursionDepth: 1 }))).main({ ui: true });
		expect(main.errors).toEqual([]);
		expect(main.notices).toEqual([{ text: expect.stringContaining("`task.maxRecursionDepth` must be 2 or more"), level: "warning" }]);
		expect(main.session.getEnabledToolNames()).toEqual([...main.toolsBefore]);
	});

	test("a later session_start installs nothing twice and runs each installed handler once", async () => {
		const main = await (await world(configured([LISTED], { maxRecursionDepth: 1 }))).main({ ui: true });
		const count = () => main.plugin.map((extension) => [...extension.handlers].map(([event, handlers]) => [event, handlers.length]));
		const installed = count();
		await main.runner.emit({ type: "session_start" });
		expect(count()).toEqual(installed);
		expect(main.notices).toHaveLength(2);
	});

	test("main's own task call passes every handler unblocked and unrevised", async () => {
		const { runner } = await (await world(OPEN)).main();
		const input = {
			context: "# Goal",
			tasks: [
				{ name: "Writer", agent: "task", task: "rewrite auth and billing, then audit the docs", solutionSpace: "open", outputSchema: {} },
				{ name: "Reader", agent: "reviewer", task: "review", solutionSpace: "one PR", schemaMode: "strict" },
			],
		};
		const before = structuredClone(input);
		expect(await runner.emitToolCall({ type: "tool_call", toolName: "task", toolCallId: "t", input })).toBeUndefined();
		expect(input).toEqual(before);
	});

	test("main's agent() and workpool() cells are refused toward the tools main has", async () => {
		const { runner, session } = await (await world(OPEN)).main();
		for (const code of ['await agent("review");', 'await workpool("task");']) {
			const verdict = await runner.emitToolCall(evalCell(code));
			expect(verdict?.block).toBe(true);
			const named = [...(verdict?.reason ?? "").matchAll(/`(\w+)` tool/g)].flatMap((match) => match[1] ?? []);
			expect(named).toEqual(["task", "subagent_swarm"]);
			expect(session.getEnabledToolNames()).toEqual(expect.arrayContaining(named));
			expect(verdict?.reason).not.toMatch(/flow|fork_task|swarm mode/);
		}
	});

	test("main's task calls are metered inside an eval cell and nowhere else", async () => {
		const opened = await world(OPEN);
		limitBudget(opened);
		const { runner } = await opened.main();
		expect(await runner.emitToolCall(evalCell("await tool.task({});"))).toBeUndefined();
		const nested = await runner.emitToolCall(nestedTaskCall);
		expect(nested?.block).toBe(true);
		expect(nested?.reason).toContain("preflight.budget");
		expect(await runner.emitToolCall(taskCall)).toBeUndefined();
	});

	test("a child follows an open main although the list has stopped being valid since", async () => {
		const opened = await world(OPEN);
		const main = await opened.main();
		opened.signedOut.add("pool");
		const orchestrator = await opened.child(main, ORCHESTRATOR);
		const worker = await opened.child(orchestrator, WORKER);
		expect([pluginTools(orchestrator), pluginTools(worker)]).toEqual([INTERNAL_TOOLS, INTERNAL_TOOLS]);
	});

	test("a child follows a closed main although the list has become valid since", async () => {
		forgetProcessState();
		const opened = await world(configured([SIGNED_OUT]));
		const main = await opened.main();
		opened.signedOut.delete("dark");
		expectNothingInjected(await opened.child(main, ORCHESTRATOR));
	});

	test("reloading the extensions of an open main installs every tool and handler once and keeps its children open", async () => {
		const opened = await world(OPEN);
		const main = await opened.main();
		opened.signedOut.add("pool");
		const reloaded = await opened.reload(main);
		expect(reloaded.plugin.some((extension) => main.plugin.includes(extension))).toBe(false);
		const installed = ({ plugin }: Booted) =>
			plugin.map(({ handlers, tools, commands }) => ({
				handlers: [...handlers].map(([event, list]) => [event, list.length]),
				tools: [...tools.keys()],
				commands: [...commands.keys()],
			}));
		expect(installed(reloaded)).toEqual(installed(main));
		const registered = main.runner.getAllRegisteredTools().map(({ definition }) => definition.name);
		expect(registered.filter((name) => name.includes("swarm")).sort()).toEqual(["subagent_swarm", "swarm_message"]);
		expect(main.session.getEnabledToolNames().sort()).toEqual([...main.toolsBefore, "subagent_swarm", "swarm_message"].sort());
		expect(main.errors).toEqual([]);
		expect(pluginTools(await opened.child(main, ORCHESTRATOR))).toEqual(INTERNAL_TOOLS);
	});

	test("reloading the extensions of a closed main still adds nothing and does not repeat the error", async () => {
		forgetProcessState();
		const opened = await world(configured([SIGNED_OUT]));
		const main = await opened.main();
		opened.signedOut.delete("dark");
		const reloaded = await opened.reload(main);
		expect(reloaded.plugin.some((extension) => main.plugin.includes(extension))).toBe(false);
		expectNothingInjected(reloaded);
		expect(main.errors).toHaveLength(1);
		expectNothingInjected(await opened.child(main, ORCHESTRATOR));
	});

	test("a list becomes valid once the model catalog finishes loading", async () => {
		const loading: ExtensionFactory = (pi) => {
			pi.on("session_start", (_event, { modelRegistry }) => {
				const available = modelRegistry.getAvailable.bind(modelRegistry);
				let pending = true;
				modelRegistry.isBackgroundRefreshPending = () => pending;
				modelRegistry.getAvailable = (...args) => (pending ? [] : available(...args));
				modelRegistry.awaitBackgroundRefresh = async () => {
					pending = false;
				};
			});
		};
		const main = await (await world(OPEN)).main({ before: [loading] });
		expect(main.errors).toEqual([]);
		expect(pluginTools(main)).toEqual(["subagent_swarm", "swarm_message"]);
	});
});

describe("the plugin's own agents are discovered only while the gate is open", () => {
	const internalAgents = async ({ session }: Booted): Promise<string[]> => {
		const { agents } = await discoverAgents(session.sessionManager.getCwd(), homedir(), session.effectiveExtensionRoots);
		return agents.filter(({ filePath }) => filePath?.startsWith(INTERNAL_ROOT)).map(({ name }) => name);
	};

	test("closed: absent; open: offered by main's task tool", async () => {
		const closed = await (await world(configured([]))).main();
		expect(await internalAgents(closed)).toEqual([]);
		expect(closed.session.getToolByName("task")?.description).not.toContain("task:low");
		const main = await (await world(OPEN)).main();
		expect(await internalAgents(main)).toEqual(expect.arrayContaining(["swarm:orchestrator", "task:low"]));
		expect(main.session.getToolByName("task")?.description).toContain("task:low");
	});

	test("a later change of the original roots is followed, and a child does not add the internal root twice", async () => {
		const opened = await world(OPEN);
		let explicit = ["/first"];
		const roots = (): EffectiveExtensionRoots => ({ explicit, configured: [], configuredLevel: "user", mode: "explicit-only" });
		const main = await opened.main({ roots });
		expect(main.session.effectiveExtensionRoots.explicit).toEqual(["/first", INTERNAL_ROOT]);
		explicit = ["/second", "/third"];
		expect(main.session.effectiveExtensionRoots.explicit).toEqual(["/second", "/third", INTERNAL_ROOT]);
		const child = await opened.child(main, ORCHESTRATOR);
		expect(child.session.effectiveExtensionRoots.explicit).toEqual(["/second", "/third", INTERNAL_ROOT]);
	});

	test("the orchestrator reads the plugin's skill and main is not offered it", async () => {
		const opened = await world(OPEN);
		const main = await opened.main();
		const orchestrator = await opened.child(main, ORCHESTRATOR);
		expect(main.session.skills.map(({ name }) => name)).not.toContain("omp-subagent-ng");
		expect(orchestrator.session.skills.map(({ name }) => name)).toContain("omp-subagent-ng");
	});
});
