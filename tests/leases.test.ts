import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { AgentRegistry, type RegisterInput } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { claim, editTargets, findConflict, type Leases, leasesFor, release, type Target } from "../extensions/_shared/leases.ts";
import isolationNudge from "../extensions/isolation-nudge/index.ts";
import { stubExtensionApi, stubExtensionContext } from "../omomp-shared/host-stub.ts";
import { loadExtension, MAIN_AGENT } from "./extension-harness.ts";

const repo = mkdtempSync(join(tmpdir(), "osm-leases-"));
Bun.spawnSync(["git", "init", "-q", repo]);
afterAll(() => rmSync(repo, { recursive: true, force: true }));

const agent = (id: string, status: RegisterInput["status"] = "running"): RegisterInput => ({
	id,
	displayName: id,
	kind: "sub",
	status,
	session: null,
});

function freshLeases(inputs: readonly RegisterInput[] = []): Leases {
	const registry = new AgentRegistry();
	for (const input of inputs) registry.register(input);
	const leases = leasesFor(repo, registry);
	if (leases === undefined) throw new Error("the test repository has no git dir");
	return leases;
}

const file = (relative: string): Target => ({ path: join(repo, relative), scope: "file" });
const tree = (relative: string): Target => ({ path: join(repo, relative), scope: "tree" });

afterEach(async () => {
	const leases = freshLeases();
	for (const holder of ["Swarm", "Swarm.A", "Swarm.B", "Other", "Other.W", "Idle", "Dead"]) await release(leases, holder);
});

describe("path leases", () => {
	test("siblings cannot claim the same file until its holder releases it; the holder may claim it again", async () => {
		const leases = freshLeases([agent("Swarm.A"), agent("Swarm.B")]);
		expect(await claim(leases, "Swarm.A", [file("src/a.ts")], "run")).toBeUndefined();
		expect(await claim(leases, "Swarm.A", [file("src/a.ts")], "run")).toBeUndefined();
		expect(await claim(leases, "Swarm.B", [file("src/a.ts")], "run")).toEqual({
			path: join(repo, "src/a.ts"),
			holder: "Swarm.A",
			leased: join(repo, "src/a.ts"),
		});
		expect(await claim(leases, "Swarm.B", [file("src/b.ts")], "run")).toBeUndefined();
		await release(leases, "Swarm.A");
		expect(await claim(leases, "Swarm.B", [file("src/a.ts")], "run")).toBeUndefined();
	});

	test("a swarm's tree lease admits its own workers and refuses the main agent and other swarms", async () => {
		const leases = freshLeases([agent("Swarm"), agent("Swarm.A"), agent("Other.W")]);
		expect(await claim(leases, "Swarm", [tree("src")], "job")).toBeUndefined();
		expect(await findConflict(leases, "Main", [file("src/deep/a.ts")])).toMatchObject({ holder: "Swarm", leased: join(repo, "src") });
		expect(await findConflict(leases, "Main", [file("README.md")])).toBeUndefined();
		expect(await findConflict(leases, "Main", [file("src-other/a.ts")])).toBeUndefined();
		expect(await claim(leases, "Swarm.A", [file("src/a.ts")], "run")).toBeUndefined();
		expect(await claim(leases, "Other.W", [file("src/b.ts")], "run")).toMatchObject({ holder: "Swarm" });
		expect((await claim(leases, "Other", [tree(".")], "job"))?.holder).toStartWith("Swarm");
	});

	test("leases of a holder that went idle or whose process is gone are stale", async () => {
		const leases = freshLeases([agent("Idle", "idle")]);
		expect(await claim(leases, "Idle", [file("src/a.ts")], "run")).toBeUndefined();
		expect(await claim(leases, "Other.W", [file("src/a.ts")], "run")).toBeUndefined();
		writeFileSync(
			join(leases.dir, "t-dead.json"),
			JSON.stringify({ path: join(repo, "lib"), scope: "tree", holder: "Dead", pid: 2 ** 22 + 17, lifetime: "job" }),
		);
		expect(await findConflict(leases, "Main", [file("lib/x.ts")])).toBeUndefined();
	});

	test("edit, write, delete and ast_edit inputs name their targets; internal URLs are not files", () => {
		const cwd = join(repo, "pkg");
		expect(
			editTargets(
				"edit",
				{ input: "*** Edit File: src/a.ts\n*** Find\nx\n*** Replace\ny\n*** Edit File: /abs/b.ts\n*** Move to: src/c.ts" },
				cwd,
			),
		).toEqual([
			{ path: join(cwd, "src/a.ts"), scope: "file" },
			{ path: "/abs/b.ts", scope: "file" },
			{ path: join(cwd, "src/c.ts"), scope: "file" },
		]);
		expect(editTargets("write", { path: "local://notes.md", content: "x" }, cwd)).toEqual([]);
		expect(editTargets("write", { path: "out/r.json", content: "x" }, cwd)).toEqual([{ path: join(cwd, "out/r.json"), scope: "file" }]);
		expect(editTargets("delete", { paths: ["build"] }, cwd)).toEqual([{ path: join(cwd, "build"), scope: "tree" }]);
		expect(editTargets("ast_edit", { ops: [], paths: ["src/**/*.ts", "lib/a*.ts"] }, cwd)).toEqual([
			{ path: join(cwd, "src"), scope: "tree" },
			{ path: join(cwd, "lib"), scope: "tree" },
		]);
		expect(editTargets("read", { path: "src/a.ts" }, cwd)).toBeUndefined();
	});
});

describe("isolation-nudge path leases", () => {
	async function setup() {
		const loaded = await loadExtension(
			(api) => isolationNudge(stubExtensionApi({ on: api.on, events: api.events, getAllTools: api.getAllTools, logger: api.logger })),
			{ cwd: repo },
		);
		const ctx = (id: string, kind: "main" | "sub"): ExtensionContext =>
			stubExtensionContext({
				agent: kind === "main" ? MAIN_AGENT : { kind, id, name: "task:low", depth: 2, parentId: "Swarm" },
				cwd: repo,
			});
		const edit = (who: ExtensionContext, target: string) =>
			loaded.toolCall(
				{
					type: "tool_call",
					toolName: "edit",
					toolCallId: `edit-${target}`,
					input: { input: `*** Edit File: ${target}\n*** Find\na\n*** Replace\nb` },
				},
				who,
			);
		const yielded = (who: ExtensionContext) =>
			loaded.emit(
				{ type: "tool_result", toolName: "yield", toolCallId: "yield-1", input: {}, content: [], isError: false, details: undefined },
				who,
			);
		return { ctx, edit, yielded };
	}

	test("a worker's edit claims the file, a sibling and the main agent are refused until its yield releases it", async () => {
		const previous = AgentRegistry.global();
		const registry = new AgentRegistry();
		for (const input of [agent("Swarm.A"), agent("Swarm.B")]) registry.register(input);
		AgentRegistry.installGlobal(registry);
		try {
			const { ctx, edit, yielded } = await setup();
			const a = ctx("Swarm.A", "sub");
			const b = ctx("Swarm.B", "sub");
			expect(await edit(a, "src/shared.ts")).toBeUndefined();
			const sibling = await edit(b, "src/shared.ts");
			expect(sibling?.block).toBe(true);
			expect(sibling?.reason).toContain("lease-conflict: `");
			expect(sibling?.reason).toContain("is leased by `Swarm.A`");
			const main = await edit(ctx("Main", "main"), "src/shared.ts");
			expect(main?.block).toBe(true);
			expect(main?.reason).toContain("The main agent does not edit what a running swarm or worker has leased");
			await yielded(a);
			expect(await edit(b, "src/shared.ts")).toBeUndefined();
			await yielded(b);
			expect(await edit(ctx("Main", "main"), "src/shared.ts")).toBeUndefined();
		} finally {
			AgentRegistry.installGlobal(previous);
		}
	});
});
