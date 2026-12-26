import { type SessionToolTopicValue, setSessionToolTopicSource, type ToolTopicSession } from "../../omomp-shared/internal-url.ts";
import { modelSlug } from "./admission.ts";
import { renderModelsMarkdown, renderSingleModelMarkdown, renderTipsMarkdown } from "./render.ts";
import {
	findModelBySlug,
	readGlobalTipsStore,
	readModelStore,
	readProjectTipsStore,
	resolveKbRoot,
	resolveProjectRoot,
	type StoreLocation,
} from "./store.ts";

export const ORCHESTRATOR_KB_TOPIC_OWNER = "omp-subagent-ng/orchestrator-kb";
export const ORCHESTRATOR_KB_TOOL = "task";

export interface AttachKbTopicsOptions extends StoreLocation {
	readonly activeModels?: () => ReadonlySet<string> | undefined;
}

export function attachOrchestratorKbTopics(session: ToolTopicSession, options: AttachKbTopicsOptions = {}): boolean {
	const kbRoot = resolveKbRoot(options);
	const projectRoot = options.projectRoot ?? (options.cwd ? resolveProjectRoot(options.cwd) : undefined);

	const result = setSessionToolTopicSource(session, ORCHESTRATOR_KB_TOPIC_OWNER, {
		tool: ORCHESTRATOR_KB_TOOL,
		topics: () => {
			const modelStore = readModelStore(kbRoot);
			const active = options.activeModels?.();
			const entries: Record<string, SessionToolTopicValue> = {
				models: () => renderModelsMarkdown(readModelStore(kbRoot), options.activeModels?.() ?? active),
				tips: () =>
					renderTipsMarkdown(
						readGlobalTipsStore(kbRoot),
						projectRoot === undefined ? null : readProjectTipsStore(projectRoot, kbRoot),
						"merged",
					),
				"tips-global": () => renderTipsMarkdown(readGlobalTipsStore(kbRoot), null, "global"),
				"tips-project": () =>
					renderTipsMarkdown(null, projectRoot === undefined ? null : readProjectTipsStore(projectRoot, kbRoot), "project"),
			};
			for (const profile of Object.values(modelStore.models)) {
				if (profile.entries.length === 0) continue;
				const slug = modelSlug(profile.modelId);
				if (slug === "") continue;
				entries[`model-${slug}`] = () => {
					const latest = readModelStore(kbRoot);
					const current = findModelBySlug(latest, slug);
					return current === undefined
						? `# 模型印象：${profile.modelId}\n\n该模型记录已移除。`
						: renderSingleModelMarkdown(latest, current);
				};
			}
			return entries;
		},
	});
	return result.kind === "registered";
}
