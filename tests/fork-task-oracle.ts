import { z, type zod } from "@oh-my-pi/pi-coding-agent";
import { USER_TODO_EDIT_CUSTOM_TYPE } from "@oh-my-pi/pi-coding-agent/tools/todo";
import type { CapturedRequest, WireRequest } from "./fork-task-host.ts";

export type Violation = { readonly at: string; readonly detail: string };

export type SideRequestMode = "compaction-prefix" | "side-extend";

export type TranscriptText = { readonly name: string; readonly text: string };

const headerSchema = z.object({ type: z.literal("session"), id: z.string() }).passthrough();
const entrySchema = z
	.object({
		type: z.string(),
		id: z.string(),
		parentId: z.string().nullable().optional(),
		customType: z.string().optional(),
		message: z.object({ role: z.string() }).passthrough().optional(),
	})
	.passthrough();

type SessionHeader = zod.infer<typeof headerSchema>;

type SessionEntry = zod.infer<typeof entrySchema>;

function linesOf(text: string): string[] {
	const lines = text.split("\n");
	if (lines.at(-1) === "") lines.pop();
	return lines;
}

function jsonLine(line: string | undefined): unknown {
	if (line === undefined) return undefined;
	try {
		return JSON.parse(line);
	} catch {
		return undefined;
	}
}

function header(line: string | undefined): SessionHeader | undefined {
	const result = headerSchema.safeParse(jsonLine(line));
	return result.success ? result.data : undefined;
}

function entry(line: string | undefined): SessionEntry | undefined {
	const result = entrySchema.safeParse(jsonLine(line));
	return result.success ? result.data : undefined;
}

export function siblingViolations(siblings: readonly TranscriptText[]): Violation[] {
	const [reference] = siblings;
	if (!reference) return [];
	const referenceLines = linesOf(reference.text);
	const referenceFrozen = referenceLines.slice(2, -2);
	const violations: Violation[] = [];
	const headerIds = new Map<string, string>();
	for (const sibling of siblings) {
		const lines = linesOf(sibling.text);
		const at = (index: number) => `${sibling.name}:${index + 1}`;
		if (lines.length < 5) {
			violations.push({
				at: sibling.name,
				detail: `has ${lines.length} lines; a fork needs a title, a header, inherited entries and a two-entry tail`,
			});
			continue;
		}
		if (lines[0] !== referenceLines[0]) violations.push({ at: at(0), detail: `title slot differs from ${reference.name}` });
		const headerBytes = Buffer.byteLength(lines[1] ?? "");
		const referenceHeaderBytes = Buffer.byteLength(referenceLines[1] ?? "");
		if (headerBytes !== referenceHeaderBytes) {
			violations.push({ at: at(1), detail: `header occupies ${headerBytes} bytes, ${reference.name}'s ${referenceHeaderBytes}` });
		}
		const id = header(lines[1])?.id;
		if (id === undefined) violations.push({ at: at(1), detail: "header is not a session header" });
		else {
			const holder = headerIds.get(id);
			if (holder !== undefined) violations.push({ at: at(1), detail: `header id ${id} repeats ${holder}` });
			headerIds.set(id, sibling.name);
		}
		const frozen = lines.slice(2, -2);
		const shared = Math.min(frozen.length, referenceFrozen.length);
		for (let index = 0; index < shared; index++) {
			if (frozen[index] !== referenceFrozen[index]) {
				violations.push({ at: at(index + 2), detail: `inherited entry differs from ${reference.name}:${index + 3}` });
			}
		}
		if (frozen.length !== referenceFrozen.length) {
			violations.push({
				at: at(shared + 2),
				detail: `inherits ${frozen.length} entries, ${reference.name} ${referenceFrozen.length}`,
			});
		}
		const leaf = entry(frozen.at(-1))?.id;
		const todo = entry(lines.at(-2));
		if (todo?.type !== "custom" || todo.customType !== USER_TODO_EDIT_CUSTOM_TYPE || todo.parentId !== leaf) {
			violations.push({ at: at(lines.length - 2), detail: `todo entry does not continue the inherited leaf ${leaf}` });
		}
		const notice = entry(lines.at(-1));
		if (notice?.type !== "message" || notice.message?.role !== "developer" || notice.parentId !== todo?.id) {
			violations.push({ at: at(lines.length - 1), detail: "fork notice does not follow the todo entry" });
		}
	}
	return violations;
}

export function wirePrefixViolations(parentNext: WireRequest, inherited: number, child: WireRequest): Violation[] {
	const violations: Violation[] = [];
	if (child.model !== parentNext.model) violations.push({ at: "model", detail: `sent ${child.model}, the parent ${parentNext.model}` });
	if (JSON.stringify(child.tools ?? []) !== JSON.stringify(parentNext.tools ?? [])) {
		violations.push({ at: "tools", detail: "tool declarations differ from the parent's request" });
	}
	for (let index = 0; index < inherited; index++) {
		const expected = JSON.stringify(parentNext.messages[index] ?? null);
		const sent = JSON.stringify(child.messages[index] ?? null);
		if (sent !== expected) violations.push({ at: `messages[${index}]`, detail: `expected ${expected}, sent ${sent}` });
	}
	return violations;
}

function stripBillingHeader(system: unknown): unknown {
	if (!Array.isArray(system)) return system;
	return system.filter((block) => {
		if (block === null || typeof block !== "object") return true;
		const text = "text" in block ? block.text : undefined;
		return typeof text !== "string" || !text.startsWith("x-anthropic-billing-header:");
	});
}

function collectCacheTtls(value: unknown, into: Set<string>): void {
	if (Array.isArray(value)) {
		for (const item of value) collectCacheTtls(item, into);
		return;
	}
	if (value === null || typeof value !== "object") return;
	for (const [key, child] of Object.entries(value)) {
		if (key === "cache_control" && child !== null && typeof child === "object") {
			const ttl = "ttl" in child && typeof child.ttl === "string" ? child.ttl : "5m";
			into.add(ttl);
			continue;
		}
		collectCacheTtls(child, into);
	}
}

function sortedCacheTtls(body: unknown): string[] {
	const ttls = new Set<string>();
	collectCacheTtls(body, ttls);
	return [...ttls].sort();
}

function normalizeWireMessages(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(normalizeWireMessages);
	if (value === null || typeof value !== "object") return value;
	const out: Record<string, unknown> = {};
	for (const [key, child] of Object.entries(value)) {
		if (key === "cache_control") continue;
		out[key] = normalizeWireMessages(child);
	}
	if (
		typeof out.role === "string" &&
		Array.isArray(out.content) &&
		out.content.length === 1 &&
		out.content[0] !== null &&
		typeof out.content[0] === "object"
	) {
		const only = out.content[0] as Record<string, unknown>;
		if (Object.keys(only).length === 2 && only.type === "text" && typeof only.text === "string") {
			out.content = only.text;
		}
	}
	return out;
}

function compareSequence(
	field: string,
	live: readonly unknown[],
	side: readonly unknown[],
	mode: SideRequestMode,
	violations: Violation[],
): void {
	switch (mode) {
		case "compaction-prefix":
			if (side.length === 0 || side.length > live.length) {
				violations.push({
					at: `${field}.length`,
					detail: `compaction sent ${side.length} items, expected 1..${live.length}`,
				});
			}
			break;
		case "side-extend":
			if (side.length <= live.length) {
				violations.push({
					at: `${field}.length`,
					detail: `side request sent ${side.length} items, expected more than live's ${live.length}`,
				});
			}
			break;
		default: {
			const unreachable: never = mode;
			throw new Error(`unreachable side request mode: ${String(unreachable)}`);
		}
	}
	const shared = Math.min(live.length, side.length);
	for (let index = 0; index < shared; index++) {
		const expected = JSON.stringify(live[index] ?? null);
		const actual = JSON.stringify(side[index] ?? null);
		if (actual !== expected) {
			violations.push({ at: `${field}[${index}]`, detail: `expected ${expected}, sent ${actual}` });
		}
	}
}

function responsesInputOf(input: string | readonly unknown[] | undefined): readonly unknown[] {
	if (input === undefined) return [];
	return typeof input === "string" ? [{ role: "user", content: input }] : input;
}

function normalizeResponsesCompactItem(item: unknown): unknown {
	if (item === null || typeof item !== "object" || Array.isArray(item)) return item;
	const out: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(item)) {
		if (key === "id") continue;
		if (key === "type" && value === "message") continue;
		if (key === "role" && value === "developer") {
			out[key] = "user";
			continue;
		}
		out[key] = value;
	}
	return out;
}

export function sideRequestViolations(live: CapturedRequest, side: CapturedRequest, mode: SideRequestMode): Violation[] {
	if (live.api !== side.api) {
		return [{ at: "api", detail: `live used ${live.api}, side used ${side.api}` }];
	}
	const violations: Violation[] = [];
	if (live.body.model !== side.body.model) {
		violations.push({ at: "model", detail: `sent ${side.body.model}, live sent ${live.body.model}` });
	}
	if (live.api === "anthropic-messages" && side.api === "anthropic-messages") {
		if (JSON.stringify(stripBillingHeader(live.body.system)) !== JSON.stringify(stripBillingHeader(side.body.system))) {
			violations.push({ at: "system", detail: "system blocks differ from live request" });
		}
		if (JSON.stringify(live.body.tools ?? []) !== JSON.stringify(side.body.tools ?? [])) {
			violations.push({ at: "tools", detail: "tool declarations differ from live request" });
		}
		if (JSON.stringify(live.body.thinking ?? null) !== JSON.stringify(side.body.thinking ?? null)) {
			violations.push({
				at: "thinking",
				detail: `sent ${JSON.stringify(side.body.thinking ?? null)}, live sent ${JSON.stringify(live.body.thinking ?? null)}`,
			});
		}
		if (JSON.stringify(live.body.output_config ?? null) !== JSON.stringify(side.body.output_config ?? null)) {
			violations.push({
				at: "output_config",
				detail: `sent ${JSON.stringify(side.body.output_config ?? null)}, live sent ${JSON.stringify(live.body.output_config ?? null)}`,
			});
		}
		if (mode === "side-extend" && (live.body.service_tier ?? null) !== (side.body.service_tier ?? null)) {
			violations.push({
				at: "service_tier",
				detail: `sent ${JSON.stringify(side.body.service_tier ?? null)}, live sent ${JSON.stringify(live.body.service_tier ?? null)}`,
			});
		}
		const liveTtls = sortedCacheTtls(live.body);
		const sideTtls = sortedCacheTtls(side.body);
		if (JSON.stringify(liveTtls) !== JSON.stringify(sideTtls)) {
			violations.push({
				at: "cacheTtls",
				detail: `sent ${JSON.stringify(sideTtls)}, live sent ${JSON.stringify(liveTtls)}`,
			});
		}
		const sideBeta = side.headers["anthropic-beta"] ?? "";
		if (sideTtls.includes("1h") && !sideBeta.includes("extended-cache-ttl")) {
			violations.push({
				at: "headers.anthropic-beta",
				detail: `1h cache TTL sent without extended-cache-ttl beta header (${JSON.stringify(sideBeta)})`,
			});
		}
		const liveMessages = normalizeWireMessages(live.body.messages) as readonly unknown[];
		const sideMessages = normalizeWireMessages(side.body.messages) as readonly unknown[];
		compareSequence("messages", liveMessages, sideMessages, mode, violations);
		return violations;
	}
	if (live.api === "openai-responses" && side.api === "openai-responses") {
		if ((live.body.instructions ?? null) !== (side.body.instructions ?? null)) {
			violations.push({ at: "instructions", detail: "instructions differ from live request" });
		}
		if ((live.body.prompt_cache_key ?? null) !== (side.body.prompt_cache_key ?? null)) {
			violations.push({
				at: "prompt_cache_key",
				detail: `sent ${JSON.stringify(side.body.prompt_cache_key ?? null)}, live sent ${JSON.stringify(live.body.prompt_cache_key ?? null)}`,
			});
		}
		const liveInput = responsesInputOf(live.body.input);
		const sideInput = responsesInputOf(side.body.input);
		if (mode === "side-extend") {
			if (JSON.stringify(live.body.tools ?? []) !== JSON.stringify(side.body.tools ?? [])) {
				violations.push({ at: "tools", detail: "tool declarations differ from live request" });
			}
			if (JSON.stringify(live.body.reasoning ?? null) !== JSON.stringify(side.body.reasoning ?? null)) {
				violations.push({
					at: "reasoning",
					detail: `sent ${JSON.stringify(side.body.reasoning ?? null)}, live sent ${JSON.stringify(live.body.reasoning ?? null)}`,
				});
			}
			if ((live.body.service_tier ?? null) !== (side.body.service_tier ?? null)) {
				violations.push({
					at: "service_tier",
					detail: `sent ${JSON.stringify(side.body.service_tier ?? null)}, live sent ${JSON.stringify(live.body.service_tier ?? null)}`,
				});
			}
			compareSequence("input", liveInput, sideInput, "side-extend", violations);
			return violations;
		}
		if (sideInput.length === 0 || sideInput.length > liveInput.length + 1) {
			violations.push({
				at: "input.length",
				detail: `compaction sent ${sideInput.length} items, expected 1..${liveInput.length + 1}`,
			});
		}
		const shared = Math.min(liveInput.length, sideInput.length);
		for (let index = 0; index < shared; index++) {
			const expected = JSON.stringify(normalizeResponsesCompactItem(liveInput[index] ?? null));
			const actual = JSON.stringify(normalizeResponsesCompactItem(sideInput[index] ?? null));
			if (actual !== expected) {
				violations.push({ at: `input[${index}]`, detail: `expected ${expected}, sent ${actual}` });
			}
		}
		return violations;
	}
	if (live.api === "openai-completions" && side.api === "openai-completions") {
		if (JSON.stringify(live.body.tools ?? []) !== JSON.stringify(side.body.tools ?? [])) {
			violations.push({ at: "tools", detail: "tool declarations differ from live request" });
		}
		compareSequence("messages", live.body.messages, side.body.messages, mode, violations);
		return violations;
	}
	return violations;
}
