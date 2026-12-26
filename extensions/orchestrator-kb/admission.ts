import path from "node:path";
import type { TipScope } from "./schema.ts";

export const MAX_MODEL_ENTRY_CHARS = 48;
export const MAX_PRINCIPLE_CHARS = 120;
export const MAX_ROUTING_FIELD_CHARS = 80;
export const MAX_TIP_CHARS = 220;

const RESERVED_ROLE_NAMES = new Set([
	"default",
	"smol",
	"slow",
	"fast",
	"high",
	"mid",
	"low",
	"free",
	"readonly",
	"reviewer",
	"orchestrator",
	"worker",
	"scout",
	"verifier",
	"adjudicator",
	"guardian",
	"self",
]);

const RESERVED_ROLE_PREFIXES = ["task:", "flow:", "swarm:", "fork:", "mentor:", "discuss:", "@"] as const;

const ISSUE_OR_PR_REF_RE = /(?:^|[\s([（【])(?:PR|issue|issues|MR)?\s*#\d+\b|\b(?:issue|pr|bug|fix|feat)[-_/#]\d+\b/i;
const DATE_STAMP_RE = /\b20\d{2}[-/.]\d{1,2}[-/.]\d{1,2}\b/;
const EPHEMERAL_PATH_RE = /(?:^|[\s`"'([（])(?:\/private)?\/tmp\/|\/var\/folders\/|\/Users\/|\/home\/|\/opt\/|~\//;
const INTERNAL_INSTANCE_URL_RE = /\b(?:agent|history|proc):\/\/[A-Za-z0-9._-]+\b/;
const MANUAL_MAINTENANCE_RE = /派一个低档子代理直接改这个文件|没更新的不算交付|直接改这个文件.*不经主会话/;

const HOST_OR_NETWORK_RE =
	/\b(?:\d{1,3}\.){3}\d{1,3}\b|https?:\/\/[^\s)]+|\b[a-z0-9-]+\.(?:local|internal|lan|xyz|dev|io|com|net|org)\b|localhost:\d+/i;
const REMOTE_HOST_ENV_RE =
	/不许在本机跑测试|构建和测试放远端|测试放\s*[a-z0-9_-]+\s*(?:和|、|,)?\s*[a-z0-9_-]*\s*跑|预览环境|测试主机|宿主机|独立(?:的)?浏览器容器|远端主机|homelab|oracle|proxmox|pve/i;
const PROJECT_COMPARE_RE = /原始\s*[a-z0-9_-]+|原软件|对照原|旧项目|老系统|上游分支.*(?:同步|合并)/i;
const REPO_SLUG_RE = /\b[a-z0-9][a-z0-9-]*\/[a-z0-9][a-z0-9._-]*\b/i;
const REPO_CODE_PATH_RE =
	/(?:^|[\s`"'([（])(?:src|apps|packages|services|server|client|web|backend|frontend|migrations|prisma|drizzle)\/[^\s`"')\]）]+/;

const ALLOWED_GLOBAL_SLUGS = new Set(["oh-my-omp/omp-subagent-ng", "oh-my-omp/shared"]);

export interface ProjectAdmissionContext {
	readonly projectRoot?: string;
	readonly repoName?: string;
	readonly repoSlug?: string;
}

export type CanonicalModelResult =
	| { readonly kind: "ok"; readonly modelId: string }
	| { readonly kind: "invalid"; readonly reason: string };

export type TextCheckResult = { readonly kind: "ok"; readonly text: string } | { readonly kind: "rejected"; readonly reason: string };

export type TipScopeDecision = { readonly kind: "global" } | { readonly kind: "project"; readonly downgradedReason?: string };

export function normalizeInlineText(raw: string): string {
	return raw.replace(/\s+/g, " ").trim();
}

export function canonicalizeModelId(raw: string): CanonicalModelResult {
	const trimmed = raw.trim();
	if (trimmed === "") return { kind: "invalid", reason: "empty model id" };
	const lower = trimmed.toLowerCase();
	for (const prefix of RESERVED_ROLE_PREFIXES) {
		if (lower.startsWith(prefix)) {
			return { kind: "invalid", reason: `tier or role name "${trimmed}" cannot be used as a model id` };
		}
	}
	const withoutThinking = trimmed.replace(/:(?:off|minimal|low|medium|high|xhigh|max|auto|inherit)$/i, "");
	const slash = withoutThinking.lastIndexOf("/");
	const base = (slash >= 0 ? withoutThinking.slice(slash + 1) : withoutThinking).trim();
	const baseLower = base.toLowerCase();
	if (base === "" || RESERVED_ROLE_NAMES.has(baseLower)) {
		return { kind: "invalid", reason: `tier or role name "${trimmed}" cannot be used as a model id` };
	}
	for (const prefix of RESERVED_ROLE_PREFIXES) {
		if (baseLower.startsWith(prefix)) {
			return { kind: "invalid", reason: `tier or role name "${trimmed}" cannot be used as a model id` };
		}
	}
	if (!/^[a-z0-9][a-z0-9._-]{1,80}$/i.test(base)) {
		return { kind: "invalid", reason: `malformed model id "${trimmed}"` };
	}
	return { kind: "ok", modelId: baseLower };
}

export function modelSlug(modelId: string): string {
	return modelId
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9._-]+/g, "-")
		.replace(/^-+|-+$/g, "");
}

function hygieneViolation(text: string, allowTmpConcept: boolean): string | undefined {
	if (text === "") return "empty text";
	if (ISSUE_OR_PR_REF_RE.test(text)) return "contains task/issue/PR identifier";
	if (DATE_STAMP_RE.test(text)) return "contains concrete date stamp";
	if (MANUAL_MAINTENANCE_RE.test(text)) return "contains obsolete manual-update directive";
	if (INTERNAL_INSTANCE_URL_RE.test(text)) return "contains concrete agent/session instance URL";
	if (!allowTmpConcept && EPHEMERAL_PATH_RE.test(text)) return "contains machine or ephemeral filesystem path";
	return undefined;
}

function projectSpecificReason(text: string, project?: ProjectAdmissionContext): string | undefined {
	if (EPHEMERAL_PATH_RE.test(text)) return "contains local or machine-specific filesystem path";
	if (HOST_OR_NETWORK_RE.test(text)) return "contains host, IP, domain or URL";
	if (REMOTE_HOST_ENV_RE.test(text)) return "references project-specific test host, cluster or preview environment";
	if (PROJECT_COMPARE_RE.test(text)) return "references project-specific baseline or reference software";
	if (REPO_CODE_PATH_RE.test(text)) return "references repository-specific source path";

	const slugMatches = text.match(new RegExp(REPO_SLUG_RE.source, "gi")) ?? [];
	for (const match of slugMatches) {
		const lower = match.toLowerCase();
		if (ALLOWED_GLOBAL_SLUGS.has(lower)) continue;
		if (lower.startsWith("task/") || lower.startsWith("help/")) continue;
		return `references repository or path slug "${match}"`;
	}

	const lowerText = text.toLowerCase();
	const projectTokens = collectProjectTokens(project);
	for (const token of projectTokens) {
		const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
		const re = new RegExp(`(?:^|[^a-z0-9_-])${escaped}(?:$|[^a-z0-9_-])`, "i");
		if (re.test(lowerText)) return `references current project identifier "${token}"`;
	}
	return undefined;
}

function collectProjectTokens(project?: ProjectAdmissionContext): readonly string[] {
	if (project === undefined) return [];
	const generic = new Set(["app", "web", "api", "core", "shared", "code", "work", "repo", "main", "test", "tmp", "dev"]);
	const tokens = new Set<string>();
	const add = (raw?: string): void => {
		if (!raw) return;
		const clean = raw.trim().toLowerCase();
		if (clean.length >= 3 && !generic.has(clean)) tokens.add(clean);
	};
	add(project.repoName);
	add(project.repoSlug);
	if (project.projectRoot) {
		const base = path.basename(project.projectRoot);
		add(base);
		for (const part of base.split(/[-_.]/)) {
			if (part.length >= 4) add(part);
		}
	}
	return [...tokens];
}

export function validateModelEntryText(raw: string, project?: ProjectAdmissionContext): TextCheckResult {
	const text = normalizeInlineText(raw);
	const violation = hygieneViolation(text, false);
	if (violation !== undefined) return { kind: "rejected", reason: violation };
	if ([...text].length > MAX_MODEL_ENTRY_CHARS) {
		return { kind: "rejected", reason: `model impression exceeds ${MAX_MODEL_ENTRY_CHARS} chars` };
	}
	const projectReason = projectSpecificReason(text, project);
	if (projectReason !== undefined) {
		return { kind: "rejected", reason: `project-specific detail not allowed in global model store (${projectReason})` };
	}
	return { kind: "ok", text };
}

export function validatePrincipleText(raw: string, project?: ProjectAdmissionContext): TextCheckResult {
	const text = normalizeInlineText(raw);
	const violation = hygieneViolation(text, false);
	if (violation !== undefined) return { kind: "rejected", reason: violation };
	if ([...text].length > MAX_PRINCIPLE_CHARS) {
		return { kind: "rejected", reason: `principle exceeds ${MAX_PRINCIPLE_CHARS} chars` };
	}
	const projectReason = projectSpecificReason(text, project);
	if (projectReason !== undefined) {
		return { kind: "rejected", reason: `project-specific detail not allowed in global model principles (${projectReason})` };
	}
	return { kind: "ok", text };
}

export function validateRoutingFields(
	taskRaw: string,
	preferredRaw: string,
	fallbackRaw: string,
	project?: ProjectAdmissionContext,
):
	| { readonly kind: "ok"; readonly task: string; readonly preferred: string; readonly fallback: string }
	| { readonly kind: "rejected"; readonly reason: string } {
	const task = normalizeInlineText(taskRaw);
	const preferred = normalizeInlineText(preferredRaw);
	const fallback = normalizeInlineText(fallbackRaw);
	for (const [field, value] of [
		["task", task],
		["preferred", preferred],
		["fallback", fallback],
	] as const) {
		const violation = hygieneViolation(value, false);
		if (violation !== undefined) return { kind: "rejected", reason: `routing.${field}: ${violation}` };
		if ([...value].length > MAX_ROUTING_FIELD_CHARS) {
			return { kind: "rejected", reason: `routing.${field} exceeds ${MAX_ROUTING_FIELD_CHARS} chars` };
		}
		const projectReason = projectSpecificReason(value, project);
		if (projectReason !== undefined) {
			return { kind: "rejected", reason: `routing.${field}: ${projectReason}` };
		}
	}
	return { kind: "ok", task, preferred, fallback };
}

export function validateTipText(raw: string): TextCheckResult {
	const text = normalizeInlineText(raw);
	const violation = hygieneViolation(text, true);
	if (violation !== undefined) return { kind: "rejected", reason: violation };
	if ([...text].length > MAX_TIP_CHARS) {
		return { kind: "rejected", reason: `tip exceeds ${MAX_TIP_CHARS} chars` };
	}
	return { kind: "ok", text };
}

export function classifyTipScope(
	requestedScope: TipScope,
	topic: string,
	text: string,
	project?: ProjectAdmissionContext,
): TipScopeDecision {
	if (requestedScope === "project") return { kind: "project" };
	const reason = projectSpecificReason(`${topic} ${text}`, project);
	if (reason !== undefined) {
		return { kind: "project", downgradedReason: reason };
	}
	return { kind: "global" };
}

export function normalizeTopicName(raw: string): string {
	return normalizeInlineText(raw).replace(/[/:\\]+/g, "-");
}
