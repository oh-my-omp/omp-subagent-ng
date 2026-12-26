import type { AgentSession } from "@oh-my-pi/pi-coding-agent";
import { availableAgents, bindAgent } from "../_shared/agent-bindings.ts";
import { canonicalizeModelId, modelSlug } from "./admission.ts";
import type { KbEntry, ModelProfile, ModelStore, RoutingRow, TipsStore } from "./schema.ts";
import { isModelStoreEmpty, isTipsStoreEmpty } from "./store.ts";

export const DEFAULT_INJECTION_MAX_CHARS = 7_500;

export async function resolveActiveBoundModels(session: AgentSession, cwd: string): Promise<ReadonlySet<string>> {
	const agents = await availableAgents(session, cwd);
	const active = new Set<string>();
	for (const agent of agents) {
		const binding = bindAgent(session, agent);
		if (binding.kind !== "resolved") continue;
		const canonical = canonicalizeModelId(binding.model.id);
		if (canonical.kind === "ok") active.add(canonical.modelId);
	}
	return active;
}

function sortEntriesByRelevance(entries: readonly KbEntry[]): KbEntry[] {
	return [...entries].sort((a, b) => b.confirmCount - a.confirmCount || b.lastConfirmedAt - a.lastConfirmedAt || a.id.localeCompare(b.id));
}

function renderRoutingTable(rows: readonly RoutingRow[]): string[] {
	if (rows.length === 0) return [];
	return ["| 任务 | 首选 | 备选或搭配 |", "|---|---|---|", ...rows.map((row) => `| ${row.task} | ${row.preferred} | ${row.fallback} |`)];
}

function renderProfileSection(profile: ModelProfile, maxEntries?: number): string[] {
	const list = maxEntries === undefined ? profile.entries : sortEntriesByRelevance(profile.entries).slice(0, maxEntries);
	if (list.length === 0) return [];
	return [`## ${profile.modelId}`, ...list.map((entry) => `- ${entry.text}`)];
}

export function renderModelsMarkdown(store: ModelStore, activeModels?: ReadonlySet<string>): string {
	if (isModelStoreEmpty(store)) {
		return "# 模型印象库\n\n当前暂无已记录的模型印象。";
	}
	const sections: string[] = ["# 模型印象库"];
	if (store.routing.length > 0 || store.principles.length > 0) {
		const summary: string[] = ["## 先看结论"];
		if (store.routing.length > 0) summary.push("", ...renderRoutingTable(store.routing));
		if (store.principles.length > 0) summary.push("", ...store.principles.map((p) => `- ${p.text}`));
		sections.push(summary.join("\n"));
	}

	const profiles = Object.values(store.models)
		.filter((profile) => profile.entries.length > 0)
		.sort((a, b) => a.modelId.localeCompare(b.modelId));

	const activeProfiles = activeModels && activeModels.size > 0 ? profiles.filter((profile) => activeModels.has(profile.modelId)) : profiles;
	const inactiveProfiles = activeModels && activeModels.size > 0 ? profiles.filter((profile) => !activeModels.has(profile.modelId)) : [];

	for (const profile of activeProfiles) {
		sections.push(renderProfileSection(profile).join("\n"));
	}
	if (inactiveProfiles.length > 0) {
		const lines = [
			"## 其他已记录模型",
			...inactiveProfiles.map(
				(profile) => `- \`${profile.modelId}\`（${profile.entries.length} 条）：\`help://task/model-${modelSlug(profile.modelId)}\``,
			),
		];
		sections.push(lines.join("\n"));
	}
	return sections.join("\n\n");
}

export function renderSingleModelMarkdown(store: ModelStore, profile: ModelProfile): string {
	const sections: string[] = [`# 模型印象：${profile.modelId}`];
	const matchedRouting = store.routing.filter(
		(row) => row.preferred.toLowerCase().includes(profile.modelId) || row.fallback.toLowerCase().includes(profile.modelId),
	);
	if (matchedRouting.length > 0) {
		sections.push(["## 适用路由", "", ...renderRoutingTable(matchedRouting)].join("\n"));
	}
	if (profile.entries.length > 0) {
		sections.push(["## 观察记录", "", ...profile.entries.map((entry) => `- ${entry.text}`)].join("\n"));
	}
	return sections.join("\n\n");
}

function renderTopicsBody(store: TipsStore): string[] {
	const sections: string[] = [];
	for (const topic of Object.keys(store.topics).sort()) {
		const entries = store.topics[topic] ?? [];
		if (entries.length === 0) continue;
		sections.push([`## ${topic}`, ...entries.map((entry) => `- ${entry.text}`)].join("\n"));
	}
	return sections;
}

export function renderTipsMarkdown(
	globalStore: TipsStore | null,
	projectStore: TipsStore | null,
	mode: "merged" | "global" | "project",
): string {
	if (mode === "global") {
		if (!globalStore || isTipsStoreEmpty(globalStore)) return "# 通用调度经验\n\n当前暂无已记录的全局调度经验。";
		return ["# 通用调度经验", ...renderTopicsBody(globalStore)].join("\n\n");
	}
	if (mode === "project") {
		if (!projectStore || isTipsStoreEmpty(projectStore)) return "# 项目专属调度经验\n\n当前项目暂无专属调度经验。";
		return ["# 项目专属调度经验", ...renderTopicsBody(projectStore)].join("\n\n");
	}

	const hasGlobal = globalStore !== null && !isTipsStoreEmpty(globalStore);
	const hasProject = projectStore !== null && !isTipsStoreEmpty(projectStore);
	if (!hasGlobal && !hasProject) return "# 调度经验库\n\n当前暂无已记录的调度经验。";

	const sections: string[] = ["# 调度经验库（全局 + 当前项目）"];
	if (hasProject && projectStore) {
		sections.push(
			"## 项目专属经验\n\n" +
				renderTopicsBody(projectStore)
					.map((s) => s.replace(/^## /gm, "### "))
					.join("\n\n"),
		);
	}
	if (hasGlobal && globalStore) {
		sections.push(
			"## 跨项目通用经验\n\n" +
				renderTopicsBody(globalStore)
					.map((s) => s.replace(/^## /gm, "### "))
					.join("\n\n"),
		);
	}
	return sections.join("\n\n");
}

export interface RenderInjectionOptions {
	readonly modelStore: ModelStore;
	readonly globalTips: TipsStore;
	readonly projectTips: TipsStore;
	readonly activeModels?: ReadonlySet<string>;
	readonly maxChars?: number;
}

function appendWithinBudget(blocks: string[], currentLen: number, candidate: string, maxChars: number): number {
	const sep = blocks.length === 0 ? 0 : 2;
	if (currentLen + sep + candidate.length > maxChars) return currentLen;
	blocks.push(candidate);
	return currentLen + sep + candidate.length;
}

function buildTipBlock(heading: string, store: TipsStore, budget: number): string | undefined {
	if (isTipsStoreEmpty(store) || budget < heading.length + 20) return undefined;
	const lines: string[] = [heading];
	let len = heading.length;
	const topics = Object.keys(store.topics).sort();
	for (const topic of topics) {
		const entries = sortEntriesByRelevance(store.topics[topic] ?? []);
		if (entries.length === 0) continue;
		const topicHeader = `### ${topic}`;
		if (len + 1 + topicHeader.length > budget) break;
		const added: string[] = [];
		let subLen = len + 1 + topicHeader.length;
		for (const entry of entries) {
			const line = `- ${entry.text}`;
			if (subLen + 1 + line.length > budget) break;
			added.push(line);
			subLen += 1 + line.length;
		}
		if (added.length > 0) {
			lines.push(topicHeader, ...added);
			len = subLen;
		}
	}
	return lines.length > 1 ? lines.join("\n") : undefined;
}

export function renderInjectionContent(options: RenderInjectionOptions): string | null {
	const { modelStore, globalTips, projectTips, activeModels } = options;
	const maxChars = options.maxChars ?? DEFAULT_INJECTION_MAX_CHARS;
	if (isModelStoreEmpty(modelStore) && isTipsStoreEmpty(globalTips) && isTipsStoreEmpty(projectTips)) {
		return null;
	}

	const footer =
		"完整查阅：`help://task/models`、`help://task/tips`、`help://task/tips-global`、`help://task/tips-project`（只读；由系统隐式维护）。";
	const header = "# 编排知识库快照（模型印象与调度经验）";
	const usableBudget = Math.max(400, maxChars - footer.length - header.length - 8);
	const bodyBlocks: string[] = [];
	let used = 0;

	if (modelStore.routing.length > 0 || modelStore.principles.length > 0) {
		const lines: string[] = ["## 模型选型结论"];
		if (modelStore.routing.length > 0) lines.push(...renderRoutingTable(modelStore.routing));
		if (modelStore.principles.length > 0) lines.push(...modelStore.principles.map((p) => `- ${p.text}`));
		used = appendWithinBudget(bodyBlocks, used, lines.join("\n"), usableBudget);
	}

	const allProfiles = Object.values(modelStore.models)
		.filter((profile) => profile.entries.length > 0)
		.sort((a, b) => a.modelId.localeCompare(b.modelId));
	const hasActiveFilter = activeModels !== undefined && activeModels.size > 0;
	const activeProfiles = hasActiveFilter ? allProfiles.filter((profile) => activeModels.has(profile.modelId)) : allProfiles;
	const inactiveProfiles = hasActiveFilter ? allProfiles.filter((profile) => !activeModels.has(profile.modelId)) : [];

	const modelBudget = Math.floor(usableBudget * 0.55);
	for (const profile of activeProfiles) {
		const remaining = modelBudget - used;
		if (remaining < 80) break;
		const lines: string[] = [`### ${profile.modelId}`];
		let len = lines[0]?.length ?? 0;
		for (const entry of sortEntriesByRelevance(profile.entries)) {
			const line = `- ${entry.text}`;
			if (len + 1 + line.length > remaining) break;
			lines.push(line);
			len += 1 + line.length;
		}
		if (lines.length > 1) {
			used = appendWithinBudget(bodyBlocks, used, lines.join("\n"), usableBudget);
		}
	}

	if (inactiveProfiles.length > 0) {
		const indexLine = `其他已记录模型（按需读 \`help://task/model-<slug>\`）：${inactiveProfiles
			.map((p) => `\`${p.modelId}\``)
			.join("、")}`;
		used = appendWithinBudget(bodyBlocks, used, indexLine, usableBudget);
	}

	const projectTipBlock = buildTipBlock("## 当前项目调度经验", projectTips, Math.max(0, usableBudget - used));
	if (projectTipBlock !== undefined) {
		used = appendWithinBudget(bodyBlocks, used, projectTipBlock, usableBudget);
	}

	const globalTipBlock = buildTipBlock("## 跨项目通用调度经验", globalTips, Math.max(0, usableBudget - used));
	if (globalTipBlock !== undefined) {
		used = appendWithinBudget(bodyBlocks, used, globalTipBlock, usableBudget);
	}

	return [header, ...bodyBlocks, footer].join("\n\n");
}
