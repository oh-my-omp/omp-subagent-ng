import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolInfo } from "@oh-my-pi/pi-coding-agent";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { taskSchema } from "@oh-my-pi/pi-coding-agent/task/types";
import isolationNudge from "../extensions/isolation-nudge/index.ts";
import { stubExtensionApi, stubExtensionContext } from "../omomp-shared/host-stub.ts";
import { type LogRecord, loadExtension, MAIN_AGENT, recordingLogger } from "./extension-harness.ts";

const root = mkdtempSync(join(tmpdir(), "osm-isolation-nudge-"));
const repo = join(root, "repo");
const plain = join(root, "plain");
mkdirSync(join(repo, ".omp", "agents"), { recursive: true });
mkdirSync(plain);
Bun.spawnSync(["git", "init", "-q", repo]);
writeFileSync(
	join(repo, ".omp", "agents", "osm-reader.md"),
	"---\nname: osm-reader\ndescription: Reads code and reports findings\ntools: read, grep\n---\nRead the code and report.\n",
);
writeFileSync(
	join(repo, ".omp", "agents", "osm-strict-lsp.md"),
	"---\nname: osm-strict-lsp\ndescription: Reads with lsp\ntools: read, lsp\nstrictTools: true\n---\nRead and report.\n",
);
writeFileSync(
	join(repo, ".omp", "agents", "osm-auditor.md"),
	"---\nname: osm-auditor\ndescription: Reviews with bash\ntools: read, bash\nreadOnly: true\n---\nReview and report.\n",
);
writeFileSync(
	join(repo, ".omp", "agents", "osm-shell.md"),
	"---\nname: osm-shell\ndescription: Runs commands\ntools: read, bash, lsp\n---\nRun and report.\n",
);
afterAll(() => rmSync(root, { recursive: true, force: true }));

const TASK_TOOL: ToolInfo = {
	name: "task",
	description: "Run subagents",
	parameters: taskSchema,
	sourceInfo: { path: "<builtin:task>", source: "builtin", scope: "user", origin: "top-level" },
};

type Item = { readonly name?: string; readonly task: string; readonly agent?: string; readonly isolated?: boolean };

async function setup(options: { readonly cwd?: string; readonly tools?: () => ToolInfo[] } = {}) {
	const cwd = options.cwd ?? repo;
	const logs: LogRecord[] = [];
	const jobs = new AsyncJobManager({});
	const loaded = await loadExtension(
		(api) =>
			isolationNudge(stubExtensionApi({ on: api.on, events: api.events, getAllTools: api.getAllTools, logger: recordingLogger(logs) })),
		{ cwd },
	);
	loaded.runtime.getAllTools = options.tools ?? (() => [TASK_TOOL]);
	const ctx = stubExtensionContext({
		agent: MAIN_AGENT,
		cwd,
		getAsyncJobSnapshot: () => ({
			running: jobs.getRunningJobs(),
			recent: [],
			delivery: { queued: 0, delivering: false, pendingJobIds: [] },
		}),
	});
	await loaded.emit({ type: "session_start" }, ctx);
	let calls = 0;
	return {
		logs,
		dispatch: (tasks: readonly Item[]) => {
			const toolCallId = `task-${++calls}`;
			return loaded
				.toolCall({ type: "tool_call", toolName: "task", toolCallId, input: { tasks } }, ctx)
				.then((outcome) => ({ toolCallId, outcome }));
		},
		call: (toolName: string, input: Record<string, unknown>) =>
			loaded.toolCall({ type: "tool_call", toolName, toolCallId: `other-${++calls}`, input }, ctx),
		settle: (toolCallId: string, spawned: readonly { index: number; id: string }[], isError = false) =>
			loaded.emit(
				{ type: "tool_result", toolName: "task", toolCallId, input: {}, content: [], isError, details: { progress: spawned } },
				ctx,
			),
		nextTurn: () => loaded.emit({ type: "turn_start", turnIndex: calls, timestamp: calls }, ctx),
		restart: () => loaded.emit({ type: "session_start" }, ctx),
		startJob: (id: string) => {
			const job = Promise.withResolvers<string>();
			jobs.register("task", id, () => job.promise, { id });
			return async () => {
				job.resolve("done");
				await jobs.getJob(id)?.promise;
			};
		},
	};
}

const WRITERS: readonly Item[] = [
	{ name: "WriterA", task: "edit module a" },
	{ name: "WriterB", task: "edit module b" },
];

describe("isolation-nudge", () => {
	test("blocks a task call that leaves two write-capable items sharing the checkout, naming both and the isolated fix", async () => {
		const h = await setup();
		const { outcome } = await h.dispatch(WRITERS);
		expect(outcome?.block).toBe(true);
		expect(outcome?.reason).toStartWith("Not dispatched — a reminder, not a rule.");
		expect(outcome?.reason).toContain("`WriterA`, `WriterB`");
		expect(outcome?.reason).toContain("Re-dispatch the writers with `isolated: true`.");
		expect(h.logs.filter((log) => log.level === "info").map((log) => log.message)).toEqual([
			"isolation-nudge reminder: blocked shared-checkout dispatch",
		]);
	});

	test("each prompt is reminded once: the same call re-dispatched runs, a changed prompt is reminded alone", async () => {
		const h = await setup();
		expect((await h.dispatch(WRITERS)).outcome?.block).toBe(true);
		expect((await h.dispatch(WRITERS)).outcome).toBeUndefined();
		await h.nextTurn();
		const { outcome } = await h.dispatch([
			{ name: "WriterA", task: "edit module a" },
			{ name: "WriterC", task: "edit module c" },
		]);
		expect(outcome?.block).toBe(true);
		expect(outcome?.reason).toContain("`WriterC`");
		expect(outcome?.reason).not.toContain("`WriterA`");
	});

	test("a single writer, a writer beside a read-only agent, and a writer beside an isolated item pass", async () => {
		const h = await setup();
		expect((await h.dispatch([{ name: "Solo", task: "edit solo" }])).outcome).toBeUndefined();
		await h.nextTurn();
		expect(
			(
				await h.dispatch([
					{ name: "Reader", agent: "osm-reader", task: "read" },
					{ name: "Edit", task: "edit one" },
				])
			).outcome,
		).toBeUndefined();
		await h.nextTurn();
		expect(
			(
				await h.dispatch([
					{ name: "Shared", task: "edit two" },
					{ name: "Own", task: "edit three", isolated: true },
				])
			).outcome,
		).toBeUndefined();
		await h.nextTurn();
		expect(await h.call("task", { task: "edit flat" })).toBeUndefined();
	});

	test("strictTools readers with lsp and readOnly review roles are not writers, while an unflagged bash role still is", async () => {
		const h = await setup();
		const readers = await h.dispatch([
			{ name: "StrictLsp", agent: "osm-strict-lsp", task: "read with lsp" },
			{ name: "Auditor", agent: "osm-auditor", task: "review the diff" },
			{ name: "Edit", task: "edit one" },
		]);
		expect(readers.outcome).toBeUndefined();
		await h.nextTurn();
		const shell = await h.dispatch([
			{ name: "Shell", agent: "osm-shell", task: "run things" },
			{ name: "Edit2", task: "edit two" },
		]);
		expect(shell.outcome?.block).toBe(true);
		expect(shell.outcome?.reason).toContain("`Shell`, `Edit2`");
	});

	test("items marked isolated: false count as writers but are never reminded", async () => {
		const h = await setup();
		const kept: readonly Item[] = [
			{ name: "KeepA", task: "edit keep a", isolated: false },
			{ name: "KeepB", task: "edit keep b", isolated: false },
		];
		expect((await h.dispatch(kept)).outcome).toBeUndefined();
		await h.nextTurn();
		const { outcome } = await h.dispatch([
			{ name: "Kept", task: "edit kept", isolated: false },
			{ name: "Fresh", task: "edit fresh" },
		]);
		expect(outcome?.block).toBe(true);
		expect(outcome?.reason).toContain("`Fresh`");
		expect(outcome?.reason).not.toContain("`Kept`");
	});

	test("a writer dispatched earlier in the same message counts until the next turn starts", async () => {
		const h = await setup();
		expect((await h.dispatch([{ name: "First", task: "edit first" }])).outcome).toBeUndefined();
		const { outcome } = await h.dispatch([{ name: "Second", task: "edit second" }]);
		expect(outcome?.block).toBe(true);
		expect(outcome?.reason).toContain("`First` (dispatched earlier in this message), `Second`");
		await h.nextTurn();
		expect((await h.dispatch([{ name: "Third", task: "edit third" }])).outcome).toBeUndefined();
	});

	test("a shared writer whose task job is still running counts; once the job ends it no longer does", async () => {
		const h = await setup();
		const first = await h.dispatch([{ name: "Background", task: "edit in background" }]);
		expect(first.outcome).toBeUndefined();
		await h.settle(first.toolCallId, [{ index: 0, id: "W-1" }]);
		const finish = h.startJob("W-1");
		await h.nextTurn();
		const blocked = await h.dispatch([{ name: "Next", task: "edit next" }]);
		expect(blocked.outcome?.block).toBe(true);
		expect(blocked.outcome?.reason).toContain("`W-1` (already running), `Next`");
		await finish();
		await h.nextTurn();
		expect((await h.dispatch([{ name: "Later", task: "edit later" }])).outcome).toBeUndefined();
	});

	test("a failed task call records no running writers", async () => {
		const h = await setup();
		const first = await h.dispatch([{ name: "Failed", task: "edit failed" }]);
		await h.settle(first.toolCallId, [{ index: 0, id: "W-2" }], true);
		h.startJob("W-2");
		await h.nextTurn();
		expect((await h.dispatch([{ name: "After", task: "edit after" }])).outcome).toBeUndefined();
	});

	test("session_start forgets which prompts were reminded", async () => {
		const h = await setup();
		expect((await h.dispatch(WRITERS)).outcome?.block).toBe(true);
		await h.restart();
		expect((await h.dispatch(WRITERS)).outcome?.block).toBe(true);
	});

	test("no nudge when the host task tool offers no isolation or the checkout is not a git repository", async () => {
		const noIsolation = await setup({ tools: () => [] });
		expect((await noIsolation.dispatch(WRITERS)).outcome).toBeUndefined();
		const notGit = await setup({ cwd: plain });
		expect((await notGit.dispatch(WRITERS)).outcome).toBeUndefined();
	});

	test("fails open with a warning when the dispatch check throws", async () => {
		const h = await setup({
			tools: () => {
				throw new Error("tool registry unavailable");
			},
		});
		expect((await h.dispatch(WRITERS)).outcome).toBeUndefined();
		expect(h.logs.filter((log) => log.level === "warn").map((log) => log.message)).toEqual(["isolation-nudge skipped a task call"]);
	});

	test("other tools and task input that is neither a batch nor an item pass untouched", async () => {
		const h = await setup();
		expect(await h.call("edit", { tasks: WRITERS })).toBeUndefined();
		expect(await h.call("task", { tasks: [{ name: "NoPrompt" }, { name: "AlsoNoPrompt" }] })).toBeUndefined();
		expect((await h.dispatch(WRITERS)).outcome?.block).toBe(true);
	});
});
