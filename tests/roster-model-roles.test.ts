import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent";
import { resolveAgentModelSelection } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { discoverAgents, getAgent } from "@oh-my-pi/pi-coding-agent/task/discovery";
import { resolveFlowModel } from "../extensions/flow/dispatch.ts";
import { flowTopics } from "../extensions/flow/docs.ts";
import { readonlyModel } from "../extensions/role-guard/index.ts";

const REPO_ROOT = join(import.meta.dir, "..");
const AGENTS_DIR = join(REPO_ROOT, "agents");
const scratch = mkdtempSync(join(tmpdir(), "osm-roster-roles-"));
mkdirSync(join(scratch, ".omp"), { recursive: true });
symlinkSync(AGENTS_DIR, join(scratch, ".omp", "agents"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const EXPECTED_ROSTER_ROLES: Readonly<Record<string, string>> = {
	"task:high": "@task-high",
	"task:mid": "@task-mid",
	"task:low": "@task-low",
	"task:readonly": "@task-low",
	"task:free": "@task-free",
	"discuss:divergent": "@discuss-divergent",
	"discuss:steady": "@discuss-steady",
	"mentor:default": "@mentor-default",
	reviewer: "@reviewer",
};

const MODEL_LESS_AGENTS: readonly string[] = [
	"swarm:orchestrator",
	"fork:self",
	"flow:scout",
	"flow:worker",
	"flow:adjudicator",
	"flow:guardian",
	"flow:verifier",
];

async function discoverShippedAgents() {
	const { agents } = await discoverAgents(scratch, scratch);
	return agents;
}

describe("roster frontmatter modelRoles bindings", () => {
	test("the 9 fixed roster definitions bind to colon-free @<role> aliases and expand through modelRoles", async () => {
		const agents = await discoverShippedAgents();
		const settings = Settings.isolated({
			modelRoles: {
				"task-high": "anthropic/claude-opus-5-6:low",
				"task-mid": "commandcode/deepseek/deepseek-v4.1-flash:xhigh,anthropic/claude-sonnet-5-6:low",
				"task-low": "openrouter/meta/muse-ember-1.1:free:max,anthropic/claude-haiku-5-5:high",
				"task-free": "commandcode/deepseek/deepseek-v4.1-flash:low",
				"discuss-divergent": "anthropic/claude-opus-5-6:medium",
				"discuss-steady": "anthropic/claude-sonnet-5-6:high",
				"mentor-default": "anthropic/claude-opus-5-6:medium",
				reviewer: "anthropic/claude-sonnet-5-6:high",
			},
		});

		for (const [name, expectedRole] of Object.entries(EXPECTED_ROSTER_ROLES)) {
			const agent = getAgent(agents, name);
			expect(agent).toBeDefined();
			expect(agent?.model).toEqual([expectedRole]);
			const selected = resolveAgentModelSelection({ agentModel: agent?.model, settings });
			expect(selected.role).toBe(expectedRole.slice(1));
			expect(selected.patterns.length).toBeGreaterThan(0);
		}

		const low = getAgent(agents, "task:low");
		const readonly = getAgent(agents, "task:readonly");
		expect(resolveAgentModelSelection({ agentModel: low?.model, settings })).toEqual(
			resolveAgentModelSelection({ agentModel: readonly?.model, settings }),
		);
	});

	test("swarm:orchestrator, fork:self and flow:* keep no frontmatter model", async () => {
		const agents = await discoverShippedAgents();
		for (const name of MODEL_LESS_AGENTS) {
			const agent = getAgent(agents, name);
			expect(agent).toBeDefined();
			expect(agent?.model).toBeUndefined();
		}
	});

	test("task.agentModelOverrides still overrides frontmatter @<role> and role-guard preserves task:low -> task:readonly inheritance", async () => {
		const agents = await discoverShippedAgents();
		const settings = Settings.isolated({
			modelRoles: { "task-low": "pool/role-low" },
			"task.agentModelOverrides": { "task:low": "pool/override-low" },
		});
		const low = getAgent(agents, "task:low");
		const overridden = resolveAgentModelSelection({
			settingsOverride: "pool/override-low",
			agentModel: low?.model,
			settings,
		});
		expect(overridden.patterns).toEqual(["pool/override-low"]);
		expect(readonlyModel({ "task:low": "pool/override-low" })).toBe("pool/override-low");
		expect(readonlyModel({})).toBeUndefined();
	});
});

describe("flow model option resolution", () => {
	test("accepts configured @<role> aliases and agent names backed by modelRoles or overrides", async () => {
		const agents = await discoverShippedAgents();
		const find = (name: string) => getAgent(agents, name);
		const settings = Settings.isolated({
			modelRoles: {
				"task-low": "pool/low:high",
				"task-mid": "pool/mid:xhigh",
			},
			"task.agentModelOverrides": {
				"task:free": "pool/free:low",
			},
		});

		expect(resolveFlowModel("@task-low", "flow:worker", settings, find)).toEqual({ kind: "ok", model: "@task-low" });
		expect(resolveFlowModel("@task-mid", "flow:worker", settings, find)).toEqual({ kind: "ok", model: "@task-mid" });
		expect(resolveFlowModel("task:low", "flow:worker", settings, find)).toEqual({ kind: "ok", model: ["@task-low"] });
		expect(resolveFlowModel("task:readonly", "flow:scout", settings, find)).toEqual({ kind: "ok", model: ["@task-low"] });
		expect(resolveFlowModel("task:free", "flow:worker", settings, find)).toEqual({ kind: "ok", model: "pool/free:low" });
		expect(resolveFlowModel(null, "task:low", settings, find)).toEqual({ kind: "ok", model: undefined });
	});

	test("rejects colon-colliding @task:<tier> forms with a diagnostic naming the colon-free role", async () => {
		const agents = await discoverShippedAgents();
		const find = (name: string) => getAgent(agents, name);
		const settings = Settings.isolated({
			modelRoles: { task: "anthropic/claude-opus-5-6:medium", "task-low": "pool/low" },
		});

		for (const [bad, expected] of [
			["@task:low", "@task-low"],
			["@task:mid", "@task-mid"],
			["@task:high", "@task-high"],
			["@task:free", "@task-free"],
			["@task:readonly", "@task-low"],
		] as const) {
			const result = resolveFlowModel(bad, "flow:worker", settings, find);
			expect(result.kind).toBe("error");
			if (result.kind === "error") {
				expect(result.message).toContain(bad);
				expect(result.message).toContain(expected);
				expect(result.message).toContain("built-in role `@task`");
			}
		}
	});

	test("rejects unbound @<role> aliases and agents with no configured model instead of falling back", async () => {
		const agents = await discoverShippedAgents();
		const find = (name: string) => getAgent(agents, name);
		const empty = Settings.isolated({});
		expect(resolveFlowModel("@task-low", "flow:worker", empty, find).kind).toBe("error");
		expect(resolveFlowModel("task:low", "flow:worker", empty, find).kind).toBe("error");
		expect(resolveFlowModel(null, "task:low", empty, find).kind).toBe("error");
		expect(resolveFlowModel(null, "flow:worker", empty, find).kind).toBe("error");
	});

	test("flow docs and swarm-orchestrator guide callers to @task-low and warn against @task:low", () => {
		const topics = flowTopics();
		expect(topics.file).toContain('model: "@task-low"');
		expect(topics.agents).toContain("@task-low");
		expect(topics.agents).toContain("@task:low");
		const orchestrator = readFileSync(join(AGENTS_DIR, "swarm-orchestrator.md"), "utf8");
		expect(orchestrator).toContain("@task-low");
		expect(orchestrator).toContain("@task:low");
	});
});
