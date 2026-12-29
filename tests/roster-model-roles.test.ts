import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Api, Model } from "@oh-my-pi/pi-ai";
import { type AgentDefinition, type AgentSession, Settings } from "@oh-my-pi/pi-coding-agent";
import { resolveAgentModelSelection } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { discoverAgents, getAgent } from "@oh-my-pi/pi-coding-agent/task/discovery";
import { resolveFlowModel } from "../extensions/flow/dispatch.ts";
import { flowTopics } from "../extensions/flow/docs.ts";
import { roleResolver } from "../extensions/fork-task/role.ts";
import { readonlyModel } from "../extensions/role-guard/index.ts";
import { bindAgent } from "../extensions/subagent-usage/agents.ts";
import { hostSessions } from "./extension-harness.ts";

const REPO_ROOT = join(import.meta.dir, "..");
const AGENTS_DIR = join(REPO_ROOT, "agents");
const scratch = mkdtempSync(join(tmpdir(), "osm-roster-roles-"));
mkdirSync(join(scratch, ".omp"), { recursive: true });
symlinkSync(AGENTS_DIR, join(scratch, ".omp", "agents"));
const sessions = hostSessions();
afterAll(() => {
	sessions.close();
	rmSync(scratch, { recursive: true, force: true });
});
afterEach(async () => {
	await sessions.disposeAll();
});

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

function makeModel(template: Model<Api>, provider: string, id: string): Model<Api> {
	return { ...template, provider, id, name: id };
}

function sessionWithRegistry(
	settings: Settings,
	activeSpec: readonly [string, string],
	availableSpecs: readonly (readonly [string, string])[],
	sessionAgents: readonly AgentDefinition[] = [],
): AgentSession {
	const base = sessions.create({ settings, sessionManager: SessionManager.inMemory(scratch) });
	const template = base.modelRegistry.getAll()[0];
	if (!template) throw new Error("expected at least one catalog model");
	const active = makeModel(template, activeSpec[0], activeSpec[1]);
	const available = availableSpecs.map(([provider, id]) => makeModel(template, provider, id));
	const overrides: Record<PropertyKey, unknown> = {
		model: active,
		thinkingLevel: "low",
		modelRegistry: { getAvailable: () => available },
		getSessionAgents: () => sessionAgents,
	};
	return new Proxy(base, {
		get(target, prop) {
			if (Object.hasOwn(overrides, prop)) return overrides[prop];
			const value = Reflect.get(target, prop, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}

describe("bindAgent and fork_task roleResolver with @<role> roster bindings", () => {
	const mainSpec = ["anthropic", "claude-opus-5-6"] as const;
	const lowSpec = ["anthropic", "claude-haiku-5-5"] as const;
	const midSpec = ["anthropic", "claude-sonnet-5-6"] as const;

	test("bindAgent resolves multi-candidate @<role> chains with the matched candidate pattern and falls back to activeModel when unbound", async () => {
		const agents = await discoverShippedAgents();
		const low = getAgent(agents, "task:low");
		const readonly = getAgent(agents, "task:readonly");
		expect(low).toBeDefined();
		expect(readonly).toBeDefined();
		if (!low || !readonly) return;

		const boundSettings = Settings.isolated({
			modelRoles: {
				"task-low": "missing/first:high,anthropic/claude-haiku-5-5:high",
			},
		});
		const boundSession = sessionWithRegistry(boundSettings, mainSpec, [mainSpec, lowSpec]);
		const bound = bindAgent(boundSession, low);
		expect(bound.kind).toBe("resolved");
		if (bound.kind === "resolved") {
			expect(bound.model.id).toBe("claude-haiku-5-5");
			expect(bound.pattern).toBe("anthropic/claude-haiku-5-5:high");
		}
		const readonlyBound = bindAgent(boundSession, readonly);
		expect(readonlyBound.kind).toBe("resolved");
		if (readonlyBound.kind === "resolved") {
			expect(readonlyBound.model.id).toBe("claude-haiku-5-5");
			expect(readonlyBound.pattern).toBe("anthropic/claude-haiku-5-5:high");
		}

		const unboundSession = sessionWithRegistry(Settings.isolated({}), mainSpec, [mainSpec, lowSpec]);
		const fallback = bindAgent(unboundSession, low);
		expect(fallback.kind).toBe("resolved");
		if (fallback.kind === "resolved") {
			expect(fallback.model.id).toBe("claude-opus-5-6");
			expect(fallback.pattern).toBe("anthropic/claude-opus-5-6:low");
		}
	});

	test("fork_task roleResolver resolves configured @<role>, honors overrides, and falls back to parent model when @<role> is unbound", async () => {
		const configuredSession = sessionWithRegistry(
			Settings.isolated({
				modelRoles: {
					"task-low": "missing/first:high,anthropic/claude-haiku-5-5:high",
					"task-mid": "anthropic/claude-sonnet-5-6:low",
				},
			}),
			mainSpec,
			[mainSpec, lowSpec, midSpec],
		);
		const resolveConfigured = roleResolver(configuredSession);
		const lowRole = await resolveConfigured("task:low");
		expect(lowRole.kind).toBe("role");
		if (lowRole.kind === "role") {
			expect(lowRole.model).toEqual(["@task-low"]);
			expect(lowRole.resolved?.id).toBe("claude-haiku-5-5");
		}
		const midRole = await resolveConfigured("task:mid");
		expect(midRole.kind).toBe("role");
		if (midRole.kind === "role") {
			expect(midRole.model).toEqual(["@task-mid"]);
			expect(midRole.resolved?.id).toBe("claude-sonnet-5-6");
		}

		const overrideSession = sessionWithRegistry(
			Settings.isolated({
				modelRoles: { "task-low": "anthropic/claude-haiku-5-5:high" },
				"task.agentModelOverrides": { "task:low": "anthropic/claude-sonnet-5-6:low" },
			}),
			mainSpec,
			[mainSpec, lowSpec, midSpec],
		);
		const overriddenRole = await roleResolver(overrideSession)("task:low");
		expect(overriddenRole.kind).toBe("role");
		if (overriddenRole.kind === "role") {
			expect(overriddenRole.model).toBe("anthropic/claude-sonnet-5-6:low");
			expect(overriddenRole.resolved?.id).toBe("claude-sonnet-5-6");
		}

		const unboundSession = sessionWithRegistry(Settings.isolated({}), mainSpec, [mainSpec, lowSpec]);
		const resolveUnbound = roleResolver(unboundSession);
		const unboundRole = await resolveUnbound("task:low");
		expect(unboundRole.kind).toBe("role");
		if (unboundRole.kind === "role") {
			expect(unboundRole.model).toEqual(["@task-low"]);
			expect(unboundRole.resolved?.id).toBe("claude-opus-5-6");
		}
	});

	test("fork_task runs agy only on a configured Antigravity model, never on the parent's", async () => {
		const agySpec = ["antigravity", "gemini-4-hydrogen"] as const;
		const agy: AgentDefinition = {
			name: "agy",
			description: "Antigravity",
			systemPrompt: "Work as agy.",
			model: ["@omp-antigravity-bridge"],
			source: "project",
		};
		const resolveAgy = (modelRoles: Record<string, string>) =>
			roleResolver(sessionWithRegistry(Settings.isolated({ modelRoles }), agySpec, [agySpec, lowSpec], [agy]))("agy");

		const refusedRoles: readonly Record<string, string>[] = [{}, { "omp-antigravity-bridge": "anthropic/claude-haiku-5-5" }];
		for (const modelRoles of refusedRoles) {
			const refused = await resolveAgy(modelRoles);
			expect(refused.kind).toBe("error");
			if (refused.kind === "error") expect(refused.message).toContain("no Antigravity model configured");
		}
		const accepted = await resolveAgy({ "omp-antigravity-bridge": "antigravity/gemini-4-hydrogen" });
		expect(accepted.kind).toBe("role");
		if (accepted.kind === "role") expect(accepted.resolved?.provider).toBe("antigravity");
	});
});
