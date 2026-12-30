import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Tool, ToolSession } from "@oh-my-pi/pi-coding-agent";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls/router";
import { canonicalizeModelId, classifyTipScope, modelSlug } from "../extensions/orchestrator-kb/admission.ts";
import { installOrchestratorKb } from "../extensions/orchestrator-kb/index.ts";
import { renderInjectionContent } from "../extensions/orchestrator-kb/render.ts";
import {
	commitKbPatch,
	projectTipsStorePath,
	readGlobalTipsStore,
	readModelStore,
	readProjectTipsStore,
	resolveProjectRoot,
} from "../extensions/orchestrator-kb/store.ts";
import { attachOrchestratorKbTopics } from "../extensions/orchestrator-kb/topics.ts";
import type { ToolTopicSession } from "../omomp-shared/internal-url.ts";
import { loadExtension } from "./extension-harness.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	InternalUrlRouter.resetForTests();
});

afterAll(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function stubTaskSession(): ToolSession & ToolTopicSession {
	const taskTool: Tool = {
		name: "task",
		label: "Task",
		description: "Dispatch subagents",
		parameters: {},
		async execute() {
			return { content: [{ type: "text", text: "ok" }], details: undefined };
		},
	} as unknown as Tool;
	const tools = new Map<string, Tool>([["task", taskTool]]);
	return {
		cwd: process.cwd(),
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => null,
		isToolActive: (name: string) => tools.has(name),
		getToolByName: (name: string) => tools.get(name),
	} as unknown as ToolSession & ToolTopicSession;
}

async function readHelp(session: ToolSession, url: string): Promise<string> {
	const resource = await InternalUrlRouter.instance().resolve(url, { session });
	return String(resource.content);
}

describe("orchestrator-kb admission and model keying", () => {
	test("canonicalizeModelId accepts real model ids and rejects tier/role aliases", () => {
		expect(canonicalizeModelId("anthropic/claude-sonnet-5-6:low")).toEqual({ kind: "ok", modelId: "claude-sonnet-5-6" });
		expect(canonicalizeModelId("deepseek-v4.1-flash")).toEqual({ kind: "ok", modelId: "deepseek-v4.1-flash" });

		for (const alias of ["task:low", "task:mid", "task:high", "flow:worker", "swarm:orchestrator", "reviewer", "default", "low"]) {
			expect(canonicalizeModelId(alias).kind).toBe("invalid");
		}
	});

	test("classifyTipScope downgrades project-specific tips from global to project", () => {
		const ctx = { projectRoot: "/work/acme-portal", repoName: "acme-portal", repoSlug: "acme/acme-portal" };

		expect(classifyTipScope("global", "核对", "核对者与作者使用不同模型，并先看双方实际执行模型", ctx)).toEqual({
			kind: "global",
		});
		expect(classifyTipScope("global", "工具边界", "flow 的 sh 不认 local://，应传真实路径", ctx)).toEqual({
			kind: "global",
		});

		const remoteHost = classifyTipScope("global", "测试", "不许在本机跑测试，构建和测试放远端主机执行", ctx);
		expect(remoteHost.kind).toBe("project");
		if (remoteHost.kind === "project") expect(remoteHost.downgradedReason).toBeDefined();

		const baselineProduct = classifyTipScope("global", "采证", "怀疑读数不对时先到原始 bb 上做同样操作对照", ctx);
		expect(baselineProduct.kind).toBe("project");

		const repoNamed = classifyTipScope("global", "分支", "acme-portal 合并前必须同步更新迁移序号", ctx);
		expect(repoNamed.kind).toBe("project");

		const repoPath = classifyTipScope("global", "派工", "修改 apps/web/routes.ts 前先查路由表", ctx);
		expect(repoPath.kind).toBe("project");
	});
});

describe("orchestrator-kb store, commit engine and project isolation", () => {
	test("model store supports add, replace, merge, drop by stable id and rejects tier names, issue refs and project leakage", () => {
		const kbRoot = makeTempDir("kb-models-");
		const projectRoot = makeTempDir("repo-alpha-");

		const first = commitKbPatch(
			{
				routingOps: [{ op: "add", task: "核对代码与设计", preferred: "claude-sonnet-5-6", fallback: "muse-ember-1.1" }],
				principleOps: [{ op: "add", text: "实现和核对用不同模型，且先查真实执行模型" }],
				modelOps: [
					{ op: "add", modelId: "anthropic/claude-sonnet-5-6", text: "核对首选，误报很少" },
					{ op: "add", modelId: "claude-sonnet-5-6", text: "擅长找并发时序漏洞" },
					{ op: "add", modelId: "task:low", text: "便宜好用" },
					{ op: "add", modelId: "deepseek-v4.1-flash", text: "在 #123 里改错了配置" },
					{ op: "add", modelId: "deepseek-v4.1-flash", text: "只改 apps/web/foo.ts 会漏" },
				],
			},
			{ kbRoot, projectRoot },
			1_000,
		);

		expect(first.appliedModels).toBe(2);
		expect(first.appliedRouting).toBe(1);
		expect(first.appliedPrinciples).toBe(1);
		expect(first.rejected.length).toBe(3);

		const storeAfterAdd = readModelStore(kbRoot);
		const sonnet = storeAfterAdd.models["claude-sonnet-5-6"];
		expect(sonnet?.entries.map((e) => [e.id, e.text])).toEqual([
			["m1", "核对首选，误报很少"],
			["m2", "擅长找并发时序漏洞"],
		]);

		const second = commitKbPatch(
			{
				modelOps: [
					{ op: "replace", modelId: "claude-sonnet-5-6", targetId: "m1", text: "核对首选：速度快且误报很少" },
					{ op: "merge", modelId: "claude-sonnet-5-6", targetIds: ["m1", "m2"], text: "核对首选：误报少且擅长并发时序" },
				],
			},
			{ kbRoot, projectRoot },
			2_000,
		);
		expect(second.appliedModels).toBe(2);
		expect(second.rejected).toEqual([]);

		const merged = readModelStore(kbRoot).models["claude-sonnet-5-6"];
		expect(merged?.entries.length).toBe(1);
		expect(merged?.entries[0]?.id).toBe("m1");
		expect(merged?.entries[0]?.text).toBe("核对首选：误报少且擅长并发时序");
		expect(merged?.entries[0]?.confirmCount).toBe(3);

		const dropped = commitKbPatch(
			{ modelOps: [{ op: "drop", modelId: "claude-sonnet-5-6", targetIds: ["m1"] }] },
			{ kbRoot, projectRoot },
			3_000,
		);
		expect(dropped.appliedModels).toBe(1);
		expect(readModelStore(kbRoot).models["claude-sonnet-5-6"]).toBeUndefined();
	});

	test("global admission downgrades project-bound tips to project store and isolates stores across repositories", () => {
		const kbRoot = makeTempDir("kb-tips-");
		const repoA = makeTempDir("repo-proj-a-");
		const repoB = makeTempDir("repo-proj-b-");

		const report = commitKbPatch(
			{
				tipOps: [
					{ op: "add", scope: "global", topic: "核对", text: "核对者与作者用不同模型，并先核对双方实际执行模型" },
					{ op: "add", scope: "global", topic: "测试与对照", text: "不许在本机跑测试，测试放远端主机并加预览环境锁" },
					{ op: "add", scope: "project", topic: "采证", text: "怀疑读数不对时先到原始系统执行同样步骤对照" },
				],
			},
			{ kbRoot, projectRoot: repoA },
			1_000,
		);

		expect(report.appliedGlobalTips).toBe(1);
		expect(report.appliedProjectTips).toBe(2);
		expect(report.downgradedToProject.length).toBe(1);

		const globalTips = readGlobalTipsStore(kbRoot);
		expect(globalTips.topics.核对?.map((e) => e.text)).toEqual(["核对者与作者用不同模型，并先核对双方实际执行模型"]);
		expect(globalTips.topics.测试与对照).toBeUndefined();

		const tipsA = readProjectTipsStore(repoA, kbRoot);
		expect(tipsA.topics.测试与对照?.length).toBe(1);
		expect(tipsA.topics.采证?.length).toBe(1);

		const tipsB = readProjectTipsStore(repoB, kbRoot);
		expect(Object.keys(tipsB.topics)).toEqual([]);
		expect(projectTipsStorePath(kbRoot, repoA)).not.toBe(projectTipsStorePath(kbRoot, repoB));
	});

	test("resolveProjectRoot maps git worktrees back to the main repository root", () => {
		const root = makeTempDir("git-main-");
		const gitDir = join(root, ".git");
		const worktreeMeta = join(gitDir, "worktrees", "wt-1");
		const worktreeDir = makeTempDir("git-wt-");
		mkdirSync(worktreeMeta, { recursive: true });
		writeFileSync(join(worktreeMeta, "commondir"), "../..\n", "utf8");
		writeFileSync(join(worktreeDir, ".git"), `gitdir: ${worktreeMeta}\n`, "utf8");

		expect(resolveProjectRoot(worktreeDir)).toBe(resolveProjectRoot(root));
	});
});

describe("help://task dynamic topic binding and budgeted rendering", () => {
	test("help://task serves models, tips, tips-global, tips-project and per-model topics dynamically without new URI scheme", async () => {
		const kbRoot = makeTempDir("kb-help-");
		const repoA = makeTempDir("kb-help-repo-a-");
		const repoB = makeTempDir("kb-help-repo-b-");
		const sessionA = stubTaskSession();
		const sessionB = stubTaskSession();

		const builtinSchemesBefore = [...InternalUrlRouter.instance().specs().keys()];
		expect(attachOrchestratorKbTopics(sessionA, { kbRoot, projectRoot: repoA })).toBe(true);
		expect(attachOrchestratorKbTopics(sessionB, { kbRoot, projectRoot: repoB })).toBe(true);
		expect([...InternalUrlRouter.instance().specs().keys()]).toEqual(builtinSchemesBefore);

		expect(await readHelp(sessionA, "help://task")).toBe(
			"help://task/models\nhelp://task/tips\nhelp://task/tips-global\nhelp://task/tips-project",
		);

		commitKbPatch(
			{
				routingOps: [{ op: "add", task: "设计已定实现", preferred: "deepseek-v4.1-flash", fallback: "claude-sonnet-5-6" }],
				modelOps: [{ op: "add", modelId: "deepseek-v4.1-flash", text: "便宜且设计给定时常一次写对" }],
				tipOps: [
					{ op: "add", scope: "global", topic: "工具边界", text: "flow 的 sh 不认 local://，应传真实路径" },
					{ op: "add", scope: "project", topic: "环境", text: "预览环境由单锁串行占用" },
				],
			},
			{ kbRoot, projectRoot: repoA },
			1_000,
		);

		const slug = modelSlug("deepseek-v4.1-flash");
		expect(await readHelp(sessionA, "help://task")).toContain(`help://task/model-${slug}`);
		expect(await readHelp(sessionA, "help://task/models")).toContain("deepseek-v4.1-flash");
		expect(await readHelp(sessionA, `help://task/model-${slug}`)).toContain("便宜且设计给定时常一次写对");
		expect(await readHelp(sessionA, "help://task/tips")).toContain("预览环境由单锁串行占用");
		expect(await readHelp(sessionA, "help://task/tips")).toContain("flow 的 sh 不认 local://");
		expect(await readHelp(sessionA, "help://task/tips-global")).not.toContain("预览环境由单锁串行占用");
		expect(await readHelp(sessionA, "help://task/tips-project")).toContain("预览环境由单锁串行占用");

		expect(await readHelp(sessionB, "help://task/tips")).toContain("flow 的 sh 不认 local://");
		expect(await readHelp(sessionB, "help://task/tips")).not.toContain("预览环境由单锁串行占用");
		expect(await readHelp(sessionB, "help://task/tips-project")).toContain("暂无专属调度经验");
	});

	test("renderInjectionContent expands active models, indexes inactive models, enforces budget and returns null when empty", () => {
		const kbRoot = makeTempDir("kb-render-");
		const repo = makeTempDir("kb-render-repo-");

		expect(
			renderInjectionContent({
				modelStore: readModelStore(kbRoot),
				globalTips: readGlobalTipsStore(kbRoot),
				projectTips: readProjectTipsStore(repo, kbRoot),
			}),
		).toBeNull();

		commitKbPatch(
			{
				routingOps: [{ op: "add", task: "核对代码", preferred: "claude-sonnet-5-6", fallback: "muse-ember-1.1" }],
				modelOps: [
					{ op: "add", modelId: "claude-sonnet-5-6", text: "核对首选且误报少" },
					{ op: "add", modelId: "retired-legacy-1.0", text: "旧模型仅用于归档查阅" },
				],
				tipOps: [
					{ op: "add", scope: "global", topic: "核对", text: "只全面核对一次，后续只复核改动部分" },
					{ op: "add", scope: "project", topic: "环境", text: "测试集群排队先看负载" },
				],
			},
			{ kbRoot, projectRoot: repo },
			1_000,
		);

		const rendered = renderInjectionContent({
			modelStore: readModelStore(kbRoot),
			globalTips: readGlobalTipsStore(kbRoot),
			projectTips: readProjectTipsStore(repo, kbRoot),
			activeModels: new Set(["claude-sonnet-5-6"]),
			maxChars: 1200,
		});
		expect(rendered).not.toBeNull();
		expect(rendered!).toContain("核对首选且误报少");
		expect(rendered!).not.toContain("旧模型仅用于归档查阅");
		expect(rendered!).toContain("retired-legacy-1.0");
		expect(rendered!).toContain("help://task/models");
		expect(rendered!.length).toBeLessThanOrEqual(1200);
	});

	test("orchestratorKb extension registers no slash commands and no new tools", async () => {
		const loaded = await loadExtension((pi) => installOrchestratorKb(pi));
		expect(loaded.extension.commands.size).toBe(0);
		expect(loaded.extension.tools.size).toBe(0);
	});
});
