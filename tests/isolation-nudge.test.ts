import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolInfo } from "@oh-my-pi/pi-coding-agent";
import { taskSchema } from "@oh-my-pi/pi-coding-agent/task/types";
import { installIsolationNudge } from "../extensions/isolation-nudge/index.ts";
import { stubExtensionApi, stubExtensionContext } from "../omomp-shared/host-stub.ts";
import { type LogRecord, loadExtension, MAIN_AGENT, recordingLogger } from "./extension-harness.ts";

const root = mkdtempSync(join(tmpdir(), "osm-isolation-nudge-"));
const repo = join(root, "repo");
const plain = join(root, "plain");
mkdirSync(join(repo, ".omp", "agents"), { recursive: true });
mkdirSync(plain);
Bun.spawnSync(["git", "init", "-q", repo]);
const role = (name: string, frontmatter: string) =>
	writeFileSync(join(repo, ".omp", "agents", `${name}.md`), `---\nname: ${name}\ndescription: test role\n${frontmatter}\n---\nWork.\n`);
role("osm-reader", "tools: read, grep");
role("osm-strict-lsp", "tools: read, lsp\nstrictTools: true");
role("osm-auditor", "tools: read, bash\nreadOnly: true");
role("osm-shell", "tools: read, bash, lsp");
afterAll(() => rmSync(root, { recursive: true, force: true }));

const TASK_TOOL: ToolInfo = {
	name: "task",
	description: "Run subagents",
	parameters: taskSchema,
	sourceInfo: { path: "<builtin:task>", source: "builtin", scope: "user", origin: "top-level" },
};

async function setup(options: { readonly cwd?: string; readonly tools?: () => ToolInfo[] } = {}) {
	const cwd = options.cwd ?? repo;
	const logs: LogRecord[] = [];
	const loaded = await loadExtension(
		(api) =>
			installIsolationNudge(
				stubExtensionApi({ on: api.on, events: api.events, getAllTools: api.getAllTools, logger: recordingLogger(logs) }),
			),
		{ cwd },
	);
	loaded.runtime.getAllTools = options.tools ?? (() => [TASK_TOOL]);
	const ctx = stubExtensionContext({ agent: MAIN_AGENT, cwd });
	let calls = 0;
	const call = (toolName: string, input: Record<string, unknown>) =>
		loaded.toolCall({ type: "tool_call", toolName, toolCallId: `call-${++calls}`, input }, ctx);
	return { logs, call };
}

const WRITER = { name: "Solo", task: "edit module a" };

describe("isolation-nudge", () => {
	test("refuses one writer without isolation, and the unchanged call again", async () => {
		const h = await setup();
		for (const input of [{ tasks: [WRITER] }, { tasks: [WRITER] }, { tasks: [{ ...WRITER, isolated: false }] }, { task: "edit flat" }]) {
			const outcome = await h.call("task", input);
			expect(outcome?.block).toBe(true);
			expect(outcome?.reason).toContain("Re-dispatch them with `isolated: true`.");
		}
	});

	test("names only the writers that would share the checkout", async () => {
		const h = await setup();
		const outcome = await h.call("task", {
			tasks: [
				WRITER,
				{ name: "Own", task: "edit module b", isolated: true },
				{ name: "Reader", agent: "osm-reader", task: "read" },
				{ name: "Shell", agent: "osm-shell", task: "run things" },
			],
		});
		expect(outcome?.reason).toStartWith("Not dispatched: `Solo`, `Shell` can write files");
	});

	test("isolated writers and read-only roles pass", async () => {
		const h = await setup();
		expect(
			await h.call("task", {
				tasks: [
					{ ...WRITER, isolated: true },
					{ name: "Reader", agent: "osm-reader", task: "read" },
					{ name: "StrictLsp", agent: "osm-strict-lsp", task: "read with lsp" },
					{ name: "Auditor", agent: "osm-auditor", task: "review the diff" },
				],
			}),
		).toBeUndefined();
	});

	test("launches made by subagent_swarm and fork_task pass", async () => {
		const h = await setup();
		for (const agent of ["swarm:orchestrator", "fork:self"]) {
			expect(await h.call("task", { tasks: [{ name: "Internal", agent, task: "work", isolated: false }] })).toBeUndefined();
		}
	});

	test("writers may share where the host offers no isolation or the directory is not a git repository", async () => {
		const noIsolation = await setup({ tools: () => [] });
		expect(await noIsolation.call("task", { tasks: [WRITER] })).toBeUndefined();
		const notGit = await setup({ cwd: plain });
		expect(await notGit.call("task", { tasks: [WRITER] })).toBeUndefined();
	});

	test("lets the call run with a warning when the check itself throws", async () => {
		const h = await setup({
			tools: () => {
				throw new Error("tool registry unavailable");
			},
		});
		expect(await h.call("task", { tasks: [WRITER] })).toBeUndefined();
		expect(h.logs.filter((log) => log.level === "warn").map((log) => log.message)).toEqual(["isolation-nudge skipped a task call"]);
	});
});
