import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { getAgentDir } from "@oh-my-pi/pi-utils/dirs";
import {
	canonicalizeModelId,
	classifyTipScope,
	modelSlug,
	normalizeInlineText,
	normalizeTopicName,
	type ProjectAdmissionContext,
	validateModelEntryText,
	validatePrincipleText,
	validateRoutingFields,
	validateTipText,
} from "./admission.ts";
import {
	type CommitReport,
	type DowngradedTipItem,
	emptyModelStore,
	emptyTipsStore,
	type KbEntry,
	type KbPatch,
	kbPatchSchema,
	type ModelProfile,
	type ModelStore,
	modelStoreSchema,
	type RejectedPatchItem,
	type RoutingRow,
	type TipsStore,
	tipsStoreSchema,
} from "./schema.ts";

export const MAX_ENTRIES_PER_MODEL = 24;
export const MAX_ENTRIES_PER_TOPIC = 24;
export const MAX_ROUTING_ROWS = 16;
export const MAX_PRINCIPLES = 12;

export interface StoreLocation {
	readonly kbRoot?: string;
	readonly cwd?: string;
	readonly projectRoot?: string;
	readonly repoName?: string;
	readonly repoSlug?: string;
}

export function defaultKbRoot(): string {
	return path.join(getAgentDir(), "subagent-ng", "kb");
}

export function resolveKbRoot(location?: StoreLocation): string {
	return location?.kbRoot ?? defaultKbRoot();
}

export function resolveProjectRoot(cwd: string): string {
	const resolved = safeRealpath(path.resolve(cwd));
	let current = resolved;
	for (;;) {
		const gitEntry = path.join(current, ".git");
		try {
			const stat = fs.lstatSync(gitEntry);
			if (stat.isDirectory()) return safeRealpath(current);
			if (stat.isFile()) {
				const raw = fs.readFileSync(gitEntry, "utf8");
				const match = /^gitdir:\s*(.+)$/m.exec(raw);
				if (match?.[1]) {
					const gitDir = path.resolve(current, match[1].trim());
					const commonDirFile = path.join(gitDir, "commondir");
					if (fs.existsSync(commonDirFile)) {
						const relCommon = fs.readFileSync(commonDirFile, "utf8").trim();
						const commonDir = path.resolve(gitDir, relCommon);
						return safeRealpath(path.dirname(commonDir));
					}
					return safeRealpath(path.dirname(gitDir));
				}
			}
		} catch {}
		const parent = path.dirname(current);
		if (parent === current) return resolved;
		current = parent;
	}
}

function safeRealpath(target: string): string {
	try {
		return fs.realpathSync(target);
	} catch {
		return path.resolve(target);
	}
}

export function projectKeyOf(projectRoot: string): string {
	const canonical = safeRealpath(projectRoot);
	const base = path
		.basename(canonical)
		.toLowerCase()
		.replace(/[^a-z0-9_-]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 32);
	const hash = createHash("sha256").update(canonical).digest("hex").slice(0, 12);
	return base ? `${base}-${hash}` : hash;
}

export function modelsStorePath(kbRoot: string): string {
	return path.join(kbRoot, "models.json");
}

export function globalTipsStorePath(kbRoot: string): string {
	return path.join(kbRoot, "tips-global.json");
}

export function projectTipsStorePath(kbRoot: string, projectRoot: string): string {
	return path.join(kbRoot, "projects", projectKeyOf(projectRoot), "tips.json");
}

function readJsonFile(file: string): unknown {
	try {
		return JSON.parse(fs.readFileSync(file, "utf8"));
	} catch {
		return undefined;
	}
}

function writeJsonAtomic(file: string, data: unknown): void {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const temp = `${file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
	fs.writeFileSync(temp, `${JSON.stringify(data, null, 2)}\n`, "utf8");
	fs.renameSync(temp, file);
}

export function readModelStore(kbRoot: string = defaultKbRoot()): ModelStore {
	const raw = readJsonFile(modelsStorePath(kbRoot));
	if (raw === undefined) return emptyModelStore();
	const parsed = modelStoreSchema.safeParse(raw);
	return parsed.success ? parsed.data : emptyModelStore();
}

export function writeModelStore(store: ModelStore, kbRoot: string = defaultKbRoot()): void {
	writeJsonAtomic(modelsStorePath(kbRoot), store);
}

export function readGlobalTipsStore(kbRoot: string = defaultKbRoot()): TipsStore {
	const raw = readJsonFile(globalTipsStorePath(kbRoot));
	if (raw === undefined) return emptyTipsStore();
	const parsed = tipsStoreSchema.safeParse(raw);
	return parsed.success ? parsed.data : emptyTipsStore();
}

export function writeGlobalTipsStore(store: TipsStore, kbRoot: string = defaultKbRoot()): void {
	writeJsonAtomic(globalTipsStorePath(kbRoot), store);
}

export function readProjectTipsStore(projectRoot: string, kbRoot: string = defaultKbRoot()): TipsStore {
	const raw = readJsonFile(projectTipsStorePath(kbRoot, projectRoot));
	if (raw === undefined) return emptyTipsStore();
	const parsed = tipsStoreSchema.safeParse(raw);
	return parsed.success ? parsed.data : emptyTipsStore();
}

export function writeProjectTipsStore(store: TipsStore, projectRoot: string, kbRoot: string = defaultKbRoot()): void {
	writeJsonAtomic(projectTipsStorePath(kbRoot, projectRoot), store);
}

export function isModelStoreEmpty(store: ModelStore): boolean {
	return (
		store.principles.length === 0 &&
		store.routing.length === 0 &&
		Object.values(store.models).every((profile) => profile.entries.length === 0)
	);
}

export function isTipsStoreEmpty(store: TipsStore): boolean {
	return Object.values(store.topics).every((entries) => entries.length === 0);
}

function nextEntryId(prefix: string, existing: readonly { readonly id: string }[]): string {
	const taken = new Set(existing.map((item) => item.id));
	let index = 1;
	while (taken.has(`${prefix}${index}`)) index += 1;
	return `${prefix}${index}`;
}

function dedupeKey(text: string): string {
	return normalizeInlineText(text).toLowerCase();
}

function upsertEntryList(
	entries: readonly KbEntry[],
	prefix: string,
	op:
		| { readonly op: "add"; readonly text: string }
		| { readonly op: "replace"; readonly targetId: string; readonly text: string }
		| { readonly op: "merge"; readonly targetIds: readonly string[]; readonly text: string }
		| { readonly op: "drop"; readonly targetIds: readonly string[] },
	maxEntries: number,
	now: number,
): { readonly kind: "ok"; readonly entries: KbEntry[] } | { readonly kind: "error"; readonly reason: string } {
	const list = entries.map((entry) => ({ ...entry }));
	switch (op.op) {
		case "add": {
			const key = dedupeKey(op.text);
			const existing = list.find((entry) => dedupeKey(entry.text) === key);
			if (existing !== undefined) {
				existing.lastConfirmedAt = now;
				existing.confirmCount += 1;
				return { kind: "ok", entries: list };
			}
			if (list.length >= maxEntries) {
				return { kind: "error", reason: `entry cap (${maxEntries}) reached; use replace or merge instead of add` };
			}
			list.push({
				id: nextEntryId(prefix, list),
				text: op.text,
				firstSeenAt: now,
				lastConfirmedAt: now,
				confirmCount: 1,
			});
			return { kind: "ok", entries: list };
		}
		case "replace": {
			const target = list.find((entry) => entry.id === op.targetId);
			if (target === undefined) return { kind: "error", reason: `target id "${op.targetId}" not found` };
			target.text = op.text;
			target.lastConfirmedAt = now;
			target.confirmCount += 1;
			return { kind: "ok", entries: list };
		}
		case "merge": {
			const idSet = new Set(op.targetIds);
			const matched = list.filter((entry) => idSet.has(entry.id));
			if (matched.length === 0) return { kind: "error", reason: `none of targetIds (${op.targetIds.join(", ")}) found` };
			const primary = matched[0];
			if (primary === undefined) return { kind: "error", reason: "empty merge targets" };
			const totalCount = matched.reduce((sum, entry) => sum + entry.confirmCount, 0);
			const earliest = matched.reduce((min, entry) => Math.min(min, entry.firstSeenAt), primary.firstSeenAt);
			const droppedIds = new Set(matched.slice(1).map((entry) => entry.id));
			primary.text = op.text;
			primary.firstSeenAt = earliest;
			primary.lastConfirmedAt = now;
			primary.confirmCount = totalCount;
			return { kind: "ok", entries: list.filter((entry) => !droppedIds.has(entry.id)) };
		}
		case "drop": {
			const idSet = new Set(op.targetIds);
			const kept = list.filter((entry) => !idSet.has(entry.id));
			if (kept.length === list.length) return { kind: "error", reason: `none of targetIds (${op.targetIds.join(", ")}) found` };
			return { kind: "ok", entries: kept };
		}
		default: {
			const unreachable: never = op;
			return unreachable;
		}
	}
}

function admissionContextOf(location?: StoreLocation): {
	readonly kbRoot: string;
	readonly projectRoot: string | undefined;
	readonly admission: ProjectAdmissionContext;
} {
	const kbRoot = resolveKbRoot(location);
	const projectRoot = location?.projectRoot ?? (location?.cwd ? resolveProjectRoot(location.cwd) : undefined);
	return {
		kbRoot,
		projectRoot,
		admission: {
			projectRoot,
			repoName: location?.repoName ?? (projectRoot ? path.basename(projectRoot) : undefined),
			repoSlug: location?.repoSlug,
		},
	};
}

export function commitKbPatch(rawPatch: KbPatch, location?: StoreLocation, now: number = Date.now()): CommitReport {
	const parsed = kbPatchSchema.safeParse(rawPatch);
	if (!parsed.success) {
		return {
			appliedModels: 0,
			appliedRouting: 0,
			appliedPrinciples: 0,
			appliedGlobalTips: 0,
			appliedProjectTips: 0,
			downgradedToProject: [],
			rejected: [{ kind: "model", op: "patch", reason: parsed.error.issues.map((i) => i.message).join("; ") }],
		};
	}

	const { kbRoot, projectRoot, admission } = admissionContextOf(location);
	const patch = parsed.data;
	const rejected: RejectedPatchItem[] = [];
	const downgradedToProject: DowngradedTipItem[] = [];

	let appliedModels = 0;
	let appliedRouting = 0;
	let appliedPrinciples = 0;
	let appliedGlobalTips = 0;
	let appliedProjectTips = 0;

	const hasModelChanges = (patch.modelOps?.length ?? 0) > 0 || (patch.routingOps?.length ?? 0) > 0 || (patch.principleOps?.length ?? 0) > 0;
	if (hasModelChanges) {
		const modelStore = readModelStore(kbRoot);
		const models: Record<string, ModelProfile> = {};
		for (const [key, profile] of Object.entries(modelStore.models)) {
			models[key] = { modelId: profile.modelId, entries: profile.entries.map((e) => ({ ...e })) };
		}
		let principles: KbEntry[] = modelStore.principles.map((p) => ({ ...p }));
		let routing: RoutingRow[] = modelStore.routing.map((r) => ({ ...r }));

		for (const op of patch.modelOps ?? []) {
			const canonical = canonicalizeModelId(op.modelId);
			if (canonical.kind === "invalid") {
				rejected.push({ kind: "model", op: op.op, reason: canonical.reason });
				continue;
			}
			const modelId = canonical.modelId;
			const current = models[modelId] ?? { modelId, entries: [] };
			if (op.op === "drop") {
				const res = upsertEntryList(current.entries, "m", op, MAX_ENTRIES_PER_MODEL, now);
				if (res.kind === "error") {
					rejected.push({ kind: "model", op: op.op, reason: `${modelId}: ${res.reason}` });
					continue;
				}
				if (res.entries.length === 0) delete models[modelId];
				else models[modelId] = { modelId, entries: res.entries };
				appliedModels += 1;
				continue;
			}
			const checked = validateModelEntryText(op.text, admission);
			if (checked.kind === "rejected") {
				rejected.push({ kind: "model", op: op.op, reason: `${modelId}: ${checked.reason}` });
				continue;
			}
			const normalizedOp =
				op.op === "add"
					? { op: "add" as const, text: checked.text }
					: op.op === "replace"
						? { op: "replace" as const, targetId: op.targetId, text: checked.text }
						: { op: "merge" as const, targetIds: op.targetIds, text: checked.text };
			const res = upsertEntryList(current.entries, "m", normalizedOp, MAX_ENTRIES_PER_MODEL, now);
			if (res.kind === "error") {
				rejected.push({ kind: "model", op: op.op, reason: `${modelId}: ${res.reason}` });
				continue;
			}
			models[modelId] = { modelId, entries: res.entries };
			appliedModels += 1;
		}

		for (const op of patch.principleOps ?? []) {
			if (op.op === "drop") {
				const res = upsertEntryList(principles, "p", op, MAX_PRINCIPLES, now);
				if (res.kind === "error") {
					rejected.push({ kind: "principle", op: op.op, reason: res.reason });
					continue;
				}
				principles = res.entries;
				appliedPrinciples += 1;
				continue;
			}
			const checked = validatePrincipleText(op.text, admission);
			if (checked.kind === "rejected") {
				rejected.push({ kind: "principle", op: op.op, reason: checked.reason });
				continue;
			}
			const res = upsertEntryList(
				principles,
				"p",
				op.op === "add" ? { op: "add", text: checked.text } : { op: "replace", targetId: op.targetId, text: checked.text },
				MAX_PRINCIPLES,
				now,
			);
			if (res.kind === "error") {
				rejected.push({ kind: "principle", op: op.op, reason: res.reason });
				continue;
			}
			principles = res.entries;
			appliedPrinciples += 1;
		}

		for (const op of patch.routingOps ?? []) {
			if (op.op === "drop") {
				const idSet = new Set(op.targetIds);
				const kept = routing.filter((row) => !idSet.has(row.id));
				if (kept.length === routing.length) {
					rejected.push({ kind: "routing", op: op.op, reason: `none of targetIds (${op.targetIds.join(", ")}) found` });
					continue;
				}
				routing = kept;
				appliedRouting += 1;
				continue;
			}
			const checked = validateRoutingFields(op.task, op.preferred, op.fallback, admission);
			if (checked.kind === "rejected") {
				rejected.push({ kind: "routing", op: op.op, reason: checked.reason });
				continue;
			}
			if (op.op === "add") {
				const existing = routing.find((row) => dedupeKey(row.task) === dedupeKey(checked.task));
				if (existing !== undefined) {
					existing.preferred = checked.preferred;
					existing.fallback = checked.fallback;
					existing.lastConfirmedAt = now;
					existing.confirmCount += 1;
				} else if (routing.length >= MAX_ROUTING_ROWS) {
					rejected.push({ kind: "routing", op: op.op, reason: `routing row cap (${MAX_ROUTING_ROWS}) reached` });
					continue;
				} else {
					routing.push({
						id: nextEntryId("r", routing),
						task: checked.task,
						preferred: checked.preferred,
						fallback: checked.fallback,
						firstSeenAt: now,
						lastConfirmedAt: now,
						confirmCount: 1,
					});
				}
				appliedRouting += 1;
				continue;
			}
			const target = routing.find((row) => row.id === op.targetId);
			if (target === undefined) {
				rejected.push({ kind: "routing", op: op.op, reason: `target id "${op.targetId}" not found` });
				continue;
			}
			target.task = checked.task;
			target.preferred = checked.preferred;
			target.fallback = checked.fallback;
			target.lastConfirmedAt = now;
			target.confirmCount += 1;
			appliedRouting += 1;
		}

		if (appliedModels > 0 || appliedRouting > 0 || appliedPrinciples > 0) {
			writeModelStore({ schema: 1, updatedAt: now, principles, routing, models }, kbRoot);
		}
	}

	if ((patch.tipOps?.length ?? 0) > 0) {
		const globalStore = readGlobalTipsStore(kbRoot);
		const projectStore = projectRoot !== undefined ? readProjectTipsStore(projectRoot, kbRoot) : undefined;
		const globalTopics: Record<string, KbEntry[]> = {};
		for (const [k, v] of Object.entries(globalStore.topics)) globalTopics[k] = v.map((e) => ({ ...e }));
		const projectTopics: Record<string, KbEntry[]> = {};
		if (projectStore !== undefined) {
			for (const [k, v] of Object.entries(projectStore.topics)) projectTopics[k] = v.map((e) => ({ ...e }));
		}

		for (const op of patch.tipOps ?? []) {
			const topic = normalizeTopicName(op.topic);
			if (topic === "") {
				rejected.push({ kind: "tip", op: op.op, reason: "empty topic" });
				continue;
			}
			if (op.op === "drop") {
				const targetMap = op.scope === "global" ? globalTopics : projectStore !== undefined ? projectTopics : undefined;
				if (targetMap === undefined) {
					rejected.push({ kind: "tip", op: op.op, reason: "project scope requires projectRoot or cwd" });
					continue;
				}
				const current = targetMap[topic] ?? [];
				const res = upsertEntryList(current, op.scope === "global" ? "g" : "l", op, MAX_ENTRIES_PER_TOPIC, now);
				if (res.kind === "error") {
					rejected.push({ kind: "tip", op: op.op, reason: `${op.scope}/${topic}: ${res.reason}` });
					continue;
				}
				if (res.entries.length === 0) delete targetMap[topic];
				else targetMap[topic] = res.entries;
				if (op.scope === "global") appliedGlobalTips += 1;
				else appliedProjectTips += 1;
				continue;
			}

			const checked = validateTipText(op.text);
			if (checked.kind === "rejected") {
				rejected.push({ kind: "tip", op: op.op, reason: `${topic}: ${checked.reason}` });
				continue;
			}

			const decision = classifyTipScope(op.scope, topic, checked.text, admission);
			const effectiveScope = decision.kind;
			const downgraded = op.scope === "global" && effectiveScope === "project";
			if (effectiveScope === "project" && projectStore === undefined) {
				rejected.push({
					kind: "tip",
					op: op.op,
					reason: downgraded
						? `downgraded to project (${decision.downgradedReason ?? "project-specific"}) but no projectRoot/cwd provided`
						: "project scope requires projectRoot or cwd",
				});
				continue;
			}
			if (downgraded) {
				downgradedToProject.push({
					topic,
					text: checked.text,
					reason: decision.downgradedReason ?? "project-specific content",
				});
			}

			const targetMap = effectiveScope === "global" ? globalTopics : projectTopics;
			const prefix = effectiveScope === "global" ? "g" : "l";
			const current = targetMap[topic] ?? [];

			const effectiveOp =
				downgraded && op.op !== "add"
					? ({ op: "add", text: checked.text } as const)
					: op.op === "add"
						? ({ op: "add", text: checked.text } as const)
						: op.op === "replace"
							? ({ op: "replace", targetId: op.targetId, text: checked.text } as const)
							: ({ op: "merge", targetIds: op.targetIds, text: checked.text } as const);

			const res = upsertEntryList(current, prefix, effectiveOp, MAX_ENTRIES_PER_TOPIC, now);
			if (res.kind === "error") {
				rejected.push({ kind: "tip", op: op.op, reason: `${effectiveScope}/${topic}: ${res.reason}` });
				continue;
			}
			targetMap[topic] = res.entries;

			if (downgraded && op.op !== "add") {
				const oldGlobal = globalTopics[topic] ?? [];
				const dropIds = op.op === "replace" ? [op.targetId] : op.targetIds;
				const pruned = oldGlobal.filter((entry) => !dropIds.includes(entry.id));
				if (pruned.length !== oldGlobal.length) {
					if (pruned.length === 0) delete globalTopics[topic];
					else globalTopics[topic] = pruned;
					appliedGlobalTips += 1;
				}
			}

			if (effectiveScope === "global") appliedGlobalTips += 1;
			else appliedProjectTips += 1;
		}

		if (appliedGlobalTips > 0) {
			writeGlobalTipsStore({ schema: 1, updatedAt: now, topics: globalTopics }, kbRoot);
		}
		if (appliedProjectTips > 0 && projectRoot !== undefined) {
			writeProjectTipsStore({ schema: 1, updatedAt: now, topics: projectTopics }, projectRoot, kbRoot);
		}
	}

	return {
		appliedModels,
		appliedRouting,
		appliedPrinciples,
		appliedGlobalTips,
		appliedProjectTips,
		downgradedToProject,
		rejected,
	};
}

export function findModelBySlug(store: ModelStore, slug: string): ModelProfile | undefined {
	const target = modelSlug(slug);
	for (const profile of Object.values(store.models)) {
		if (modelSlug(profile.modelId) === target) return profile;
	}
	return undefined;
}
