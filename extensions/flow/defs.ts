import { createHash } from "node:crypto";
import { buildOutputValidator } from "@oh-my-pi/pi-coding-agent/tools/output-schema-validator";

export type Json = null | boolean | number | string | readonly Json[] | { readonly [key: string]: Json };
export type JsonObject = { readonly [key: string]: Json };

export type Result<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly problems: readonly string[] };

export type RefSource =
	| { readonly kind: "input"; readonly name: string }
	| { readonly kind: "box"; readonly box: string }
	| { readonly kind: "raise"; readonly box: string; readonly type: string };

export type Ref = {
	readonly text: string;
	readonly source: RefSource;
	readonly path: readonly string[];
	readonly multi: boolean;
};

type Common = {
	readonly inputs: Readonly<Record<string, Ref>>;
	readonly handle: Readonly<Record<string, number>>;
	readonly limit: number | undefined;
	readonly fingerprint: string;
};

export type Check = { readonly boxes: readonly string[] };

export type CommandCheck = Check & { readonly rejects: readonly number[] };

export type AgentBox = Common & {
	readonly kind: "agent";
	readonly agent: string;
	readonly model: string | undefined;
	readonly brief: string;
	readonly out: JsonObject;
	readonly raises: readonly string[];
	readonly isolated: boolean | undefined;
	readonly prepare: string | undefined;
	readonly bound: number;
	readonly splits: number;
	readonly checks: Check | undefined;
};

export type CommandParse = "text" | "json" | "lines";

export type CommandBox = Common & {
	readonly kind: "command";
	readonly command: string;
	readonly parse: CommandParse;
	readonly out: JsonObject | undefined;
	readonly checks: CommandCheck | undefined;
};

export type Box = AgentBox | CommandBox;

const NAME = /^[A-Za-z_][A-Za-z0-9_-]*$/;
const PATH_KEY = /^[^.[\]!#<>@\s]+$/;
const PLACEHOLDER = /\{\{\s*([A-Za-z_][A-Za-z0-9_-]*)\s*\}\}/g;

export const isName = (text: string): boolean => NAME.test(text);
export const isArray = (value: Json): value is readonly Json[] => Array.isArray(value);
export const isObject = (value: Json): value is JsonObject => typeof value === "object" && value !== null && !Array.isArray(value);

export function stableText(value: Json): string {
	if (isArray(value)) return `[${value.map(stableText).join(",")}]`;
	if (isObject(value)) {
		const keys = Object.keys(value).sort();
		return `{${keys.map((key) => `${JSON.stringify(key)}:${stableText(value[key] ?? null)}`).join(",")}}`;
	}
	return JSON.stringify(value);
}

const fingerprintOf = (value: Json): string => createHash("sha256").update(stableText(value)).digest("hex").slice(0, 12);

export function parseJson(text: string): Result<Json> {
	try {
		return { ok: true, value: JSON.parse(text) as Json };
	} catch (error) {
		return { ok: false, problems: [`not JSON: ${error instanceof Error ? error.message : String(error)}`] };
	}
}

function plainJson(node: unknown, at: string, problems: string[]): Json {
	if (node === null || typeof node === "boolean" || typeof node === "string") return node;
	if (typeof node === "number") {
		if (Number.isFinite(node)) return node;
		problems.push(`${at}: ${node} is not a JSON number`);
		return null;
	}
	if (Array.isArray(node)) return node.map((element, index) => plainJson(element, `${at}[${index}]`, problems));
	if (typeof node === "object") {
		const prototype: unknown = Object.getPrototypeOf(node);
		if (prototype === Object.prototype || prototype === null) {
			const copy: Record<string, Json> = {};
			for (const [key, value] of Object.entries(node)) copy[key] = plainJson(value, `${at}.${key}`, problems);
			return copy;
		}
	}
	problems.push(`${at}: not a JSON value`);
	return null;
}

export function jsonOf(value: unknown): Result<Json> {
	if (typeof value === "string") return parseJson(value);
	const problems: string[] = [];
	const json = plainJson(value, "$", problems);
	return problems.length > 0 ? { ok: false, problems } : { ok: true, value: json };
}

export function parseRef(text: string): Result<Ref> {
	const bad = (why: string): Result<Ref> => ({ ok: false, problems: [`reference "${text}": ${why}`] });
	const each = text.endsWith("[]");
	const body = each ? text.slice(0, -2) : text;
	const bang = body.indexOf("!");
	if (bang >= 0) {
		const box = body.slice(0, bang);
		const type = body.slice(bang + 1);
		if (each) return bad("a raise port takes no `[]`; it already yields one item per raising item");
		if (!NAME.test(box) || !NAME.test(type)) return bad("expected `<box>!<type>`");
		return { ok: true, value: { text, source: { kind: "raise", box, type }, path: [], multi: true } };
	}
	const parts = body.split(".");
	const head = parts[0] ?? "";
	if (!NAME.test(head)) return bad("expected `<box>`, `<box>.<field>` or `input.<name>`");
	if (head === "input") {
		const name = parts[1] ?? "";
		if (!NAME.test(name)) return bad("expected `input.<name>`");
		const path = parts.slice(2);
		if (!path.every((key) => PATH_KEY.test(key))) return bad("empty or malformed field name");
		return { ok: true, value: { text, source: { kind: "input", name }, path, multi: each } };
	}
	const path = parts.slice(1);
	if (!path.every((key) => PATH_KEY.test(key))) return bad("empty or malformed field name");
	return { ok: true, value: { text, source: { kind: "box", box: head }, path, multi: each } };
}

const AGENT_KEYS: Record<string, true> = {
	agent: true,
	model: true,
	brief: true,
	in: true,
	out: true,
	raises: true,
	handle: true,
	isolated: true,
	prepare: true,
	limit: true,
	bound: true,
	splits: true,
	checks: true,
};
const COMMAND_KEYS: Record<string, true> = {
	command: true,
	in: true,
	handle: true,
	limit: true,
	checks: true,
	rejects: true,
	parse: true,
	out: true,
};
const DEFAULT_REJECTS: readonly number[] = [1];
const isRejectCode = (value: Json): value is number => typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 125;

export function parseBox(name: string, raw: Json): Result<Box> {
	const problems: string[] = [];
	const say = (text: string): void => {
		problems.push(`${name}: ${text}`);
	};
	if (!NAME.test(name) || name === "input") return { ok: false, problems: [`"${name}" is not a usable box name`] };
	if (!isObject(raw)) return { ok: false, problems: [`${name}: a box is an object`] };
	const isAgent = "agent" in raw;
	const isCommand = "command" in raw;
	if (isAgent === isCommand) return { ok: false, problems: [`${name}: a box has exactly one of \`agent\` and \`command\``] };
	for (const key of Object.keys(raw)) {
		if (isAgent && key === "rejects")
			say("`rejects` belongs to a command box that `checks` another; an agent box rejects through its yield");
		else if ((isAgent ? AGENT_KEYS : COMMAND_KEYS)[key] !== true) say(`unknown field \`${key}\``);
	}

	const text = (key: string): string => {
		const value = raw[key];
		if (typeof value === "string" && value.trim().length > 0) return value;
		say(`\`${key}\` is a non-empty string`);
		return "";
	};
	const count = (key: string, fallback: number | undefined): number | undefined => {
		const value = raw[key];
		if (value === undefined) return fallback;
		if (typeof value === "number" && Number.isInteger(value) && value > 0) return value;
		say(`\`${key}\` is a positive integer`);
		return fallback;
	};
	const record = <T>(key: string, read: (entry: Json, field: string) => T | undefined): Record<string, T> => {
		const value = raw[key];
		const out: Record<string, T> = {};
		if (value === undefined) return out;
		if (!isObject(value)) {
			say(`\`${key}\` is an object`);
			return out;
		}
		for (const [field, entry] of Object.entries(value)) {
			if (!NAME.test(field)) {
				say(`\`${key}.${field}\` is not a usable name`);
				continue;
			}
			const parsed = read(entry, field);
			if (parsed !== undefined) out[field] = parsed;
		}
		return out;
	};

	const inputs = record<Ref>("in", (entry, field) => {
		if (typeof entry !== "string") {
			say(`\`in.${field}\` is a reference string`);
			return undefined;
		}
		const ref = parseRef(entry);
		if (ref.ok) return ref.value;
		for (const problem of ref.problems) say(problem);
		return undefined;
	});
	const ports = Object.values(inputs).filter((ref) => ref.source.kind === "raise").length;
	if (ports > 1) say("at most one input may be a raise port");
	if (ports > 0 && Object.values(inputs).some((ref) => ref.multi && ref.source.kind !== "raise"))
		say("a raise port takes no `[]` input beside it");
	const handle = record<number>("handle", (entry, field) => {
		if (typeof entry === "number" && Number.isInteger(entry) && entry > 0) return entry;
		say(`\`handle.${field}\` is a positive integer`);
		return undefined;
	});
	const limit = count("limit", undefined);
	const template = isAgent ? text("brief") : text("command");
	const prepare = isAgent && raw.prepare !== undefined ? text("prepare") : undefined;
	for (const match of `${template}\n${prepare ?? ""}`.matchAll(PLACEHOLDER)) {
		const used = match[1] ?? "";
		if (!(used in inputs)) say(`\`{{${used}}}\` names no input of this box`);
	}
	const fingerprint = fingerprintOf(raw);
	const checksRaw = raw.checks;
	const checked = checksRaw === undefined ? undefined : checkedBoxes(checksRaw);
	if (checked?.ok === false) for (const problem of checked.problems) say(problem);
	const check: Check | undefined = checked?.ok === true ? { boxes: checked.value } : undefined;

	if (!isAgent) {
		const rejectsRaw = raw.rejects;
		if (rejectsRaw !== undefined) {
			if (checksRaw === undefined) say("`rejects` belongs to a box that `checks` another");
			else if (!isArray(rejectsRaw) || rejectsRaw.length === 0 || !rejectsRaw.every(isRejectCode))
				say("`rejects` is a non-empty array of exit codes from 1 to 125");
		}
		const parseRaw = raw.parse;
		const parse: CommandParse = parseRaw === "json" || parseRaw === "lines" ? parseRaw : "text";
		if (parseRaw !== undefined && parse === "text") say("`parse` is `json` or `lines`");
		const outRaw = raw.out;
		const out = outRaw !== undefined && isObject(outRaw) ? outRaw : undefined;
		if (outRaw !== undefined && out === undefined) say("`out` is the JSON Schema of the result");
		const unusable = out === undefined ? undefined : buildOutputValidator(out).error;
		if (unusable !== undefined) say(`\`out\` is not a usable JSON Schema: ${unusable}`);
		if (problems.length > 0) return { ok: false, problems };
		const checks: CommandCheck | undefined =
			check === undefined
				? undefined
				: { ...check, rejects: rejectsRaw !== undefined && isArray(rejectsRaw) ? rejectsRaw.filter(isRejectCode) : DEFAULT_REJECTS };
		return { ok: true, value: { kind: "command", command: template, parse, out, checks, inputs, handle, limit, fingerprint } };
	}

	const agent = text("agent");
	const modelRaw = raw.model;
	if (modelRaw !== undefined && (typeof modelRaw !== "string" || modelRaw.trim().length === 0)) say("`model` names an agent");
	const out = raw.out;
	if (out === undefined || !isObject(out)) say("`out` is the JSON Schema of the result");
	const raisesRaw = raw.raises;
	const raises: string[] = [];
	if (raisesRaw !== undefined) {
		if (!isArray(raisesRaw)) say("`raises` is an array of names");
		else
			for (const entry of raisesRaw) {
				if (typeof entry === "string" && NAME.test(entry)) raises.push(entry);
				else say("`raises` is an array of names");
			}
	}
	const isolatedRaw = raw.isolated;
	if (isolatedRaw !== undefined && typeof isolatedRaw !== "boolean") say("`isolated` is a boolean");
	const bound = count("bound", 3) ?? 3;
	const splits = count("splits", 0) ?? 0;
	if (problems.length > 0 || out === undefined || !isObject(out)) return { ok: false, problems };
	return {
		ok: true,
		value: {
			kind: "agent",
			agent,
			model: typeof modelRaw === "string" ? modelRaw : undefined,
			brief: template,
			out,
			raises,
			isolated: typeof isolatedRaw === "boolean" ? isolatedRaw : undefined,
			prepare,
			bound,
			splits,
			checks: check,
			inputs,
			handle,
			limit,
			fingerprint,
		},
	};
}

function checkedBoxes(raw: Json): Result<readonly string[]> {
	const names = typeof raw === "string" ? [raw] : isArray(raw) ? raw : [];
	if (names.length === 0 || !names.every((name): name is string => typeof name === "string" && NAME.test(name)))
		return { ok: false, problems: ["`checks` names a box or is a non-empty array of box names"] };
	return { ok: true, value: [...new Set(names)] };
}

export const textOf = (value: Json): string => (typeof value === "string" ? value : JSON.stringify(value, null, 1));

export function fill(template: string, inputs: Readonly<Record<string, Json>>, quote: (text: string) => string = (text) => text): string {
	return template.replace(PLACEHOLDER, (_whole, name: string) => quote(textOf(inputs[name] ?? null)));
}

export const shellWord = (text: string): string => `'${text.replaceAll("'", "'\\''")}'`;
