import { z, type zod } from "@oh-my-pi/pi-coding-agent";
import { USER_TODO_EDIT_CUSTOM_TYPE } from "@oh-my-pi/pi-coding-agent/tools/todo";
import type { WireRequest } from "./fork-task-host.ts";

export type Violation = { readonly at: string; readonly detail: string };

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
