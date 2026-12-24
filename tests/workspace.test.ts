import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { escapeHarnessTags } from "@oh-my-pi/pi-coding-agent/session/harness-tags";
import { runPrepare, writePrepare } from "../extensions/_shared/workspace.ts";
import { handBackFailure, keptTaskBranch } from "../extensions/flow/dispatch.ts";

let dir: string;
beforeEach(async () => {
	dir = await fs.mkdtemp(path.join(os.tmpdir(), "osm-workspace-"));
});
afterEach(async () => {
	await fs.rm(dir, { recursive: true, force: true });
});

async function git(cwd: string, ...args: string[]): Promise<void> {
	const child = Bun.spawn(["git", "-C", cwd, ...args], { stdout: "ignore", stderr: "pipe" });
	if ((await child.exited) !== 0) throw new Error(await new Response(child.stderr).text());
}

async function repo(): Promise<string> {
	const root = path.join(dir, "repo");
	await fs.mkdir(root);
	await git(root, "init", "-q");
	await fs.writeFile(path.join(root, "a.txt"), "one\n");
	await git(root, "add", "a.txt");
	await git(root, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init");
	return root;
}

test("a task branch OMP kept instead of merging it is found by the session's id", async () => {
	const root = await repo();
	await git(root, "branch", "omp/task/Worker");
	expect(await keptTaskBranch("Worker", root)).toBe("omp/task/Worker");
	expect(await keptTaskBranch("Other", root)).toBeUndefined();
});

describe("OMP's report on handing changes back", () => {
	const reportWith = (summary: string): string =>
		`<task-result>\n<output>done</output>\n<merge-summary>\n${escapeHarnessTags(summary)}\n</merge-summary>\n</task-result>`;

	test("a warning in the merge summary is the reason the changes did not arrive", () => {
		const text = reportWith("\n\n<system-notification>Patch did not apply: a.txt</system-notification>");
		expect(handBackFailure(text)).toBe("Patch did not apply: a.txt");
	});

	test("a clean merge summary, or none, reports no failure", () => {
		expect(handBackFailure(reportWith("Merged branches: omp/task/Worker"))).toBeUndefined();
		expect(handBackFailure("<system-notification>unrelated</system-notification>")).toBeUndefined();
	});
});

describe("prepare command", () => {
	test("runs once in the child's workspace", async () => {
		const child = path.join(dir, "child.jsonl");
		const cwd = path.join(dir, "work");
		await fs.mkdir(cwd);
		await writePrepare(child, "echo ready >> prepared.txt");
		expect(await runPrepare(child, cwd)).toEqual({ kind: "ran" });
		expect(await runPrepare(child, cwd)).toEqual({ kind: "none" });
		expect(await fs.readFile(path.join(cwd, "prepared.txt"), "utf8")).toBe("ready\n");
	});

	test("a failing command reports its exit code and output", async () => {
		const child = path.join(dir, "child.jsonl");
		await writePrepare(child, "echo no lockfile; exit 3");
		const result = await runPrepare(child, dir);
		if (result.kind !== "failed") throw new Error(`the command did not fail: ${result.kind}`);
		expect(result.message).toContain("exited with 3");
		expect(result.message).toContain("no lockfile");
	});
});
