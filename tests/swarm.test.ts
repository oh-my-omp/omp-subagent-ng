import { describe, expect, test } from "bun:test";
import { assignmentOf, type Brief, paramsSchema } from "../extensions/swarm/brief.ts";
import { mainToolSet, orchestrationRoom } from "../extensions/swarm/tools.ts";

const REGISTERED = new Set(["read", "bash", "task", "fork_task", "flow", "subagent_swarm", "flow_split"]);

describe("main tool set", () => {
	test("swarm hides task, fork_task and flow and activates subagent_swarm", () => {
		expect(mainToolSet(["read", "task", "bash", "fork_task", "flow"], REGISTERED, "swarm")).toEqual(["read", "bash", "subagent_swarm"]);
	});

	test("swarm leaves an already swapped set alone", () => {
		expect(mainToolSet(["read", "bash", "subagent_swarm"], REGISTERED, "swarm")).toBeUndefined();
	});

	test("swarm hides a delegation tool that came back after the swap", () => {
		expect(mainToolSet(["read", "subagent_swarm", "task"], REGISTERED, "swarm")).toEqual(["read", "subagent_swarm"]);
	});

	test("direct restores the registered delegation tools when subagent_swarm was active", () => {
		expect(mainToolSet(["read", "subagent_swarm"], new Set(["read", "task", "flow", "subagent_swarm"]), "direct")).toEqual([
			"read",
			"task",
			"flow",
		]);
	});

	test("direct changes nothing when subagent_swarm was never active", () => {
		expect(mainToolSet(["read", "task", "fork_task", "flow"], REGISTERED, "direct")).toBeUndefined();
	});
});

describe("orchestration room", () => {
	test.each([
		[1, 0, false],
		[0, 0, false],
		[2, 0, true],
		[3, 0, true],
		[2, 1, false],
		[-1, 0, true],
		[-1, 5, true],
	])("task.maxRecursionDepth %d at depth %d → %p", (max, depth, room) => {
		expect(orchestrationRoom(max, depth)).toBe(room);
	});
});

const BRIEF = {
	goal: "Decide whether the cache layer can be removed",
	request: "能不能删掉缓存层？\n\n先看看谁在用",
	deliverable: "A report at local://cache.md",
	aspects: ["callers of the cache", "hit rates in the logs"],
	difficulty: "subtle",
	stakes: "decide",
	surface: "src/cache (12 files), 3 services",
	verify: "bun test",
	changes: "none",
};

describe("brief", () => {
	test("every given field reaches the orchestrator's assignment", () => {
		const brief: Brief = paramsSchema.parse({
			...BRIEF,
			known: [{ fact: "only api uses Cache.get", source: "src/api.ts:40" }],
			hardPart: "the name Cache is reused by an unrelated LRU",
			shared: "src/cache/index.ts",
			constraints: ["do not push"],
		});
		const assignment = assignmentOf(brief);
		for (const piece of [
			"Decide whether the cache layer can be removed",
			"> 能不能删掉缓存层？",
			"> 先看看谁在用",
			"A report at local://cache.md",
			"1. callers of the cache",
			"2. hit rates in the logs",
			"only api uses Cache.get (src/api.ts:40)",
			"the name Cache is reused by an unrelated LRU",
			"src/cache (12 files), 3 services",
			"src/cache/index.ts",
			"bun test",
			"- do not push",
		]) {
			expect(assignment).toContain(piece);
		}
	});

	test("an omitted optional field leaves no section behind", () => {
		const assignment = assignmentOf(paramsSchema.parse(BRIEF));
		expect(assignment).not.toContain("# Known");
		expect(assignment).not.toContain("# Shared reading");
		expect(assignment).not.toContain("# Constraints");
	});

	test("a brief without aspects is refused", () => {
		expect(paramsSchema.safeParse({ ...BRIEF, aspects: [] }).success).toBe(false);
	});

	test("an unknown difficulty is refused", () => {
		expect(paramsSchema.safeParse({ ...BRIEF, difficulty: "hard" }).success).toBe(false);
	});
});
