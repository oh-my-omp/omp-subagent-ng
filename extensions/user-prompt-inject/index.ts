import { readFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { DeveloperMessage } from "@oh-my-pi/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { isLocalAgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session-handle";
import type { CustomMessage } from "@oh-my-pi/pi-coding-agent/session/messages";
import { getAgentDir } from "@oh-my-pi/pi-utils/dirs";
import { createDeltaStream, type Delta, SHARED_CARRIER_TYPE } from "../../omomp-shared/context-delta.ts";
import { resolveOnlineRoleModels } from "../../omomp-shared/model-policy.ts";
import { attachUserIntent, renderUserIntentReference, USER_INTENT_SOURCE } from "../../omomp-shared/user-intent.ts";
import { gated } from "../_shared/activation.ts";
import { callerSession } from "../_shared/caller-session.ts";
import { errorText } from "../_shared/errors.ts";
import { admitsModel } from "../_shared/model-admission.ts";
import { discoverSpecFiles, isEnabled, parseFrontmatter, unquote } from "../_shared/spec-files.ts";
import { type BranchNeed, createTranscriptReader, liveView, type RootView, type TranscriptReader } from "./transcript.ts";

const FILE_PATTERN = /^PROMPT-INJECT-.+\.md$/i;
const PLACEHOLDER_PATTERN = /\{\{\s*((?:user_prompt|ask_answers|user_intent)\b[^}]*?)\s*\}\}/g;
const SCALAR_PATTERN = /^user_prompt\[(-?\d+)\]$/;
const SLICE_PATTERN = /^user_prompt\[(-?\d+):(-?\d+|e)\]$/;
const ANSWERS_EXPR = "ask_answers";
const INTENT_EXPR = "user_intent";

type SliceEnd = { readonly kind: "end" } | { readonly kind: "index"; readonly value: number };

type Segment =
	| { readonly kind: "text"; readonly text: string }
	| { readonly kind: "scalar"; readonly index: number }
	| { readonly kind: "slice"; readonly start: number; readonly end: SliceEnd }
	| { readonly kind: "answers" }
	| { readonly kind: "intent" };

type TargetSet = { readonly kind: "all" } | { readonly kind: "names"; readonly names: ReadonlySet<string> };

type InjectSpec = {
	readonly name: string;
	readonly targets: TargetSet;
	readonly segments: readonly Segment[];
	readonly filePath: string;
};

type SpecParse =
	| { readonly kind: "ok"; readonly spec: InjectSpec }
	| { readonly kind: "disabled" }
	| { readonly kind: "invalid"; readonly reason: string };

type RootLookup = { readonly kind: "ok"; readonly view: RootView } | { readonly kind: "missing"; readonly reason: string };

function parseTargets(value: string): TargetSet | null {
	let s = value.trim();
	if (s.startsWith("[") && s.endsWith("]")) s = s.slice(1, -1);
	const items = s
		.split(",")
		.map((x) => unquote(x).toLowerCase())
		.filter((x) => x !== "");
	if (items.length === 0) return null;
	if (items.includes("*")) return { kind: "all" };
	return { kind: "names", names: new Set(items) };
}

type TemplateParse = { readonly kind: "ok"; readonly segments: readonly Segment[] } | { readonly kind: "invalid"; readonly reason: string };

function parseTemplate(body: string): TemplateParse {
	const segments: Segment[] = [];
	let last = 0;
	for (const m of body.matchAll(PLACEHOLDER_PATTERN)) {
		const at = m.index ?? 0;
		if (at > last) segments.push({ kind: "text", text: body.slice(last, at) });
		const expr = (m[1] ?? "").replace(/\s+/g, "");
		const scalar = expr.match(SCALAR_PATTERN);
		const slice = expr.match(SLICE_PATTERN);
		if (scalar) {
			segments.push({ kind: "scalar", index: Number(scalar[1]) });
		} else if (slice) {
			const end: SliceEnd = slice[2] === "e" ? { kind: "end" } : { kind: "index", value: Number(slice[2]) };
			segments.push({ kind: "slice", start: Number(slice[1]), end });
		} else if (expr === ANSWERS_EXPR) {
			segments.push({ kind: "answers" });
		} else if (expr === INTENT_EXPR) {
			segments.push({ kind: "intent" });
		} else {
			return {
				kind: "invalid",
				reason: `unsupported placeholder "${m[0]}" (use user_prompt[i], user_prompt[a:b] where b may be e, ask_answers, or user_intent)`,
			};
		}
		last = at + m[0].length;
	}
	if (last < body.length) segments.push({ kind: "text", text: body.slice(last) });
	return { kind: "ok", segments };
}

function parseSpecFile(path: string): SpecParse {
	let raw: string;
	try {
		raw = readFileSync(path, "utf8");
	} catch (error) {
		return { kind: "invalid", reason: `unreadable: ${String(error)}` };
	}
	const parsed = parseFrontmatter(raw);
	if (!parsed) return { kind: "invalid", reason: "missing frontmatter" };
	const { fields, body } = parsed;
	if (!isEnabled(fields)) return { kind: "disabled" };
	const targets = fields.target ? parseTargets(fields.target) : null;
	if (!targets) return { kind: "invalid", reason: "missing target" };
	const template = body.trim();
	if (template === "") return { kind: "invalid", reason: "empty body" };
	const parsedTemplate = parseTemplate(template);
	switch (parsedTemplate.kind) {
		case "invalid":
			return parsedTemplate;
		case "ok": {
			const label = basename(path)
				.replace(/^PROMPT-INJECT-/i, "")
				.replace(/\.md$/i, "");
			return {
				kind: "ok",
				spec: {
					name: fields.name ? unquote(fields.name) : label,
					targets,
					segments: parsedTemplate.segments,
					filePath: path,
				},
			};
		}
		default: {
			const unreachable: never = parsedTemplate;
			return unreachable;
		}
	}
}

function clampBound(bound: number, length: number): number {
	const n = bound < 0 ? length + bound : bound;
	return Math.min(Math.max(n, 0), length);
}

function renderSegment(segment: Segment, root: RootView): string {
	const { prompts } = root;
	switch (segment.kind) {
		case "text":
			return segment.text;
		case "scalar": {
			const i = segment.index < 0 ? prompts.length + segment.index : segment.index;
			return i >= 0 && i < prompts.length ? prompts.at(i) : "";
		}
		case "slice": {
			const start = clampBound(segment.start, prompts.length);
			let end: number;
			switch (segment.end.kind) {
				case "end":
					end = prompts.length;
					break;
				case "index":
					end = clampBound(segment.end.value, prompts.length);
					break;
				default: {
					const unreachable: never = segment.end;
					return unreachable;
				}
			}
			const parts: string[] = [];
			for (let i = start; i < end; i++) parts.push(`<user_prompt index="${i}">\n${prompts.at(i)}\n</user_prompt>`);
			return parts.join("\n");
		}
		case "answers":
			return root.answers.map((answer, i) => `<ask_answer index="${i}">\n${answer}\n</ask_answer>`).join("\n");
		case "intent":
			return renderUserIntentReference(root.intent) ?? "";
		default: {
			const unreachable: never = segment;
			return unreachable;
		}
	}
}

function renderSpec(spec: InjectSpec, root: RootView): string {
	const body = spec.segments.map((s) => renderSegment(s, root)).join("");
	const name = spec.name.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
	return `<user-prompt-inject name="${name}">\n${body}\n</user-prompt-inject>`;
}

function rootView(ctx: ExtensionContext, need: BranchNeed, reader: TranscriptReader): RootLookup {
	const registry = AgentRegistry.global();
	const visited = new Set<string>();
	let id = ctx.agent.parentId;
	while (id !== undefined) {
		if (visited.has(id)) return { kind: "missing", reason: `parent cycle at ${id}` };
		visited.add(id);
		const ref = registry.get(id);
		if (!ref) return { kind: "missing", reason: `ancestor ${id} not in registry` };
		if (ref.kind === "main") {
			if (!ref.session) return { kind: "missing", reason: `root ${id} has no live session` };
			if (isLocalAgentSession(ref.session)) return { kind: "ok", view: liveView(ref.session.sessionManager.getBranch(), need) };
			const file = ref.session.sessionManager.getSessionFile();
			if (!file) return { kind: "missing", reason: "root session on another thread has no persisted transcript" };
			return { kind: "ok", view: reader.read(file, need) };
		}
		id = ref.parentId;
	}
	return { kind: "missing", reason: "no main ancestor" };
}

function isTargeted(spec: InjectSpec, agentName: string): boolean {
	switch (spec.targets.kind) {
		case "all":
			return true;
		case "names":
			return spec.targets.names.has(agentName);
		default: {
			const unreachable: never = spec.targets;
			return unreachable;
		}
	}
}

function needOf(specs: readonly InjectSpec[]): BranchNeed {
	let prompts = false;
	let answers = false;
	let intent = false;
	for (const spec of specs) {
		for (const segment of spec.segments) {
			if (segment.kind === "answers") answers = true;
			else if (segment.kind === "intent") intent = true;
			else if (segment.kind !== "text") prompts = true;
		}
	}
	return { prompts, answers, intent };
}

function intentDeltaOf(current: string | null, baseline: string | null): Delta {
	if (current === null || current === baseline) return { kind: "none" };
	return { kind: "text", body: current };
}

function sameMessageSlot(a: AgentMessage, b: AgentMessage): boolean {
	if (a.role !== b.role || a.timestamp !== b.timestamp) return false;
	if (a.role === "custom" && b.role === "custom") {
		return a.customType === b.customType && a.content === b.content;
	}
	return true;
}

function messageTextContains(content: CustomMessage["content"] | DeveloperMessage["content"], needle: string): boolean {
	if (typeof content === "string") return content.includes(needle);
	const texts: string[] = [];
	for (const block of content) {
		if (block.type === "text") texts.push(block.text);
	}
	return texts.join("\n").includes(needle);
}

function alreadyCarriedInMessages(messages: readonly AgentMessage[], content: string, uncommittedStart: number): boolean {
	const firstNewline = content.indexOf("\n");
	const openTag = firstNewline >= 0 ? content.slice(0, firstNewline + 1) : content;
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i];
		if (message === undefined) continue;
		if (message.role === "custom") {
			if (message.customType === USER_INTENT_SOURCE) {
				if (i >= uncommittedStart) return true;
				if (messageTextContains(message.content, openTag)) return messageTextContains(message.content, content);
			} else if (message.customType === SHARED_CARRIER_TYPE && messageTextContains(message.content, openTag)) {
				return i >= uncommittedStart || messageTextContains(message.content, content);
			}
		} else if (message.role === "developer" && message.attribution === "agent") {
			if (messageTextContains(message.content, openTag)) return messageTextContains(message.content, content);
		}
	}
	return false;
}

function indexAfterSlot(messages: readonly AgentMessage[], slot: AgentMessage | null, fallbackIndex: number): number {
	if (slot === null) return 0;
	for (let i = messages.length - 1; i >= 0; i--) {
		const candidate = messages[i];
		if (candidate !== undefined && sameMessageSlot(candidate, slot)) return i + 1;
	}
	return Math.min(fallbackIndex, messages.length);
}

type PersistedRunDelta = {
	readonly afterSlot: AgentMessage | null;
	readonly fallbackIndex: number;
	readonly message: CustomMessage;
};

export default gated((pi) => {
	installUserPromptInject(pi);
});

export function installUserPromptInject(pi: ExtensionAPI): void {
	attachUserIntent(pi, {
		ports: {
			resolveModels: (ctx, roles) => {
				const session = callerSession(ctx);
				return session === undefined
					? []
					: resolveOnlineRoleModels(ctx, roles).filter(({ model, level }) => admitsModel(session, model, level));
			},
		},
	});

	let active: InjectSpec[] = [];
	let need: BranchNeed = { prompts: false, answers: false, intent: false };
	const reader = createTranscriptReader();
	const intentDelta = createDeltaStream(USER_INTENT_SOURCE);
	let warnedReason: string | null = null;
	let frozenPrefix: string | null = null;
	let frozenIntentBaseline: string | null = null;
	let inRunPersistedDeltas: PersistedRunDelta[] = [];

	const currentIntentRendered = (ctx: ExtensionContext): string | null | undefined => {
		if (!need.intent || active.length === 0) return undefined;
		try {
			const root = rootView(ctx, need, reader);
			return root.kind === "ok" ? renderUserIntentReference(root.view.intent) : undefined;
		} finally {
			reader.release();
		}
	};

	pi.on("session_start", (_event, ctx) => {
		active = [];
		need = { prompts: false, answers: false, intent: false };
		warnedReason = null;
		frozenPrefix = null;
		frozenIntentBaseline = null;
		inRunPersistedDeltas = [];
		reader.reset();
		try {
			if (ctx.agent.kind !== "sub") return;
			const found: InjectSpec[] = [];
			for (const path of discoverSpecFiles(
				FILE_PATTERN,
				[import.meta.dir, join(getAgentDir(), "extensions", "user-prompt-inject")],
				ctx.cwd,
			)) {
				const parsed = parseSpecFile(path);
				switch (parsed.kind) {
					case "ok":
						if (isTargeted(parsed.spec, ctx.agent.name)) found.push(parsed.spec);
						break;
					case "disabled":
						break;
					case "invalid":
						pi.logger.warn(`user-prompt-inject: skipping ${path}: ${parsed.reason}`);
						break;
					default: {
						const unreachable: never = parsed;
						return unreachable;
					}
				}
			}
			active = found;
			need = needOf(found);
			if (active.length > 0) {
				pi.logger.info(`user-prompt-inject: ${ctx.agent.name} (${ctx.agent.id}) ← ${active.map((s) => s.name).join(", ")}`);
			}
		} catch (error) {
			pi.logger.warn("user-prompt-inject: session_start failed", { error: errorText(error) });
		}
	});

	pi.on("turn_start", () => {
		intentDelta.turnStarted();
	});

	pi.on("agent_end", () => {
		inRunPersistedDeltas = [];
	});

	pi.on("before_agent_start", (_event, ctx) => {
		try {
			if (ctx.agent.kind !== "sub" || frozenPrefix === null || !need.intent) return undefined;
			const current = currentIntentRendered(ctx);
			if (current === undefined) return undefined;
			return intentDelta.atPrompt(ctx, intentDeltaOf(current, frozenIntentBaseline));
		} catch (error) {
			pi.logger.warn("user-prompt-inject: before_agent_start failed", { error: errorText(error) });
			return undefined;
		}
	});

	pi.on("tool_result", (_event, ctx) => {
		try {
			if (ctx.agent.kind !== "sub" || frozenPrefix === null || !need.intent) return undefined;
			const current = currentIntentRendered(ctx);
			if (current === undefined) return undefined;
			return intentDelta.afterTools(ctx, intentDeltaOf(current, frozenIntentBaseline));
		} catch (error) {
			pi.logger.warn("user-prompt-inject: tool_result failed", { error: errorText(error) });
			return undefined;
		}
	});

	// CACHE-PREFIX-EXEMPT(context-mutation): prepends the targeted PROMPT-INJECT blocks rendered from the root's user prompts; they change only when the root receives a new prompt
	pi.on("context", (event, ctx) => {
		try {
			if (active.length === 0) return;
			const root = rootView(ctx, need, reader);
			switch (root.kind) {
				case "missing":
					if (warnedReason !== root.reason) {
						warnedReason = root.reason;
						pi.logger.warn(`user-prompt-inject: ${ctx.agent.id}: ${root.reason}; not injecting`);
					}
					return;
				case "ok":
					break;
				default: {
					const unreachable: never = root;
					return unreachable;
				}
			}
			if (need.intent) {
				const initialTurn = frozenPrefix === null;
				if (frozenPrefix === null) {
					frozenPrefix = active.map((spec) => renderSpec(spec, root.view)).join("\n\n");
					frozenIntentBaseline = renderUserIntentReference(root.view.intent);
				}
				const headMessage: DeveloperMessage = {
					role: "developer",
					content: [{ type: "text", text: frozenPrefix }],
					attribution: "agent",
					timestamp: event.messages[0]?.timestamp ?? Date.now(),
				};
				const working: AgentMessage[] = [...event.messages];
				for (const item of inRunPersistedDeltas) {
					if (working.some((candidate) => sameMessageSlot(candidate, item.message))) continue;
					const at = indexAfterSlot(working, item.afterSlot, item.fallbackIndex);
					working.splice(at, 0, item.message);
				}
				if (!initialTurn && ctx.agent.kind === "sub") {
					const pending = intentDelta.atPrompt(ctx, intentDeltaOf(renderUserIntentReference(root.view.intent), frozenIntentBaseline));
					if (pending !== undefined) {
						const selfRef = AgentRegistry.global().get(ctx.agent.id);
						const selfSession = selfRef?.session && isLocalAgentSession(selfRef.session) ? selfRef.session : undefined;
						if (selfSession !== undefined) {
							const committed = selfSession.agent.state.messages;
							const afterSlot = committed.at(-1) ?? null;
							const insertAt = indexAfterSlot(working, afterSlot, committed.length);
							if (!alreadyCarriedInMessages(working, pending.message.content, insertAt)) {
								const lastTimestamp = afterSlot?.timestamp ?? 0;
								const customMsg: CustomMessage = {
									role: "custom",
									customType: pending.message.customType,
									content: pending.message.content,
									display: pending.message.display,
									attribution: pending.message.attribution,
									timestamp: Math.max(Date.now(), lastTimestamp + 1),
								};
								selfSession.agent.appendMessage(customMsg);
								selfSession.sessionManager.appendCustomMessageEntry(
									customMsg.customType,
									customMsg.content,
									customMsg.display,
									undefined,
									customMsg.attribution,
									customMsg.timestamp,
								);
								inRunPersistedDeltas.push({ afterSlot, fallbackIndex: insertAt, message: customMsg });
								working.splice(insertAt, 0, customMsg);
							}
						}
					}
				}
				return { messages: [headMessage, ...working] };
			}
			const text = active.map((spec) => renderSpec(spec, root.view)).join("\n\n");
			const message: DeveloperMessage = {
				role: "developer",
				content: [{ type: "text", text }],
				attribution: "agent",
				timestamp: event.messages[0]?.timestamp ?? Date.now(),
			};
			return { messages: [message, ...event.messages] };
		} catch (error) {
			pi.logger.warn("user-prompt-inject: context failed", { error: errorText(error) });
		} finally {
			reader.release();
		}
	});
}
