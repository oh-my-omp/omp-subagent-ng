import * as assert from "node:assert";
import * as buffer from "node:buffer";
import * as crypto from "node:crypto";
import * as events from "node:events";
import fs from "node:fs";
import fsPromises from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as stringDecoder from "node:string_decoder";
import * as url from "node:url";
import * as util from "node:util";
import type { PreflightJson, RecordedCall } from "../_shared/cost-preflight.ts";
import type { AgentOptions, AgentTypes, Call, Json, Known } from "./kernel.ts";

declare var self: Worker;

export type WorkerRequest =
	| {
			readonly id: string;
			readonly kind: "flow";
			readonly compiledCode: string;
			readonly goal: PreflightJson;
			readonly knownResults: Readonly<Record<string, Known>>;
			readonly hardCap: number;
			readonly cwd: string;
	  }
	| {
			readonly id: string;
			readonly kind: "eval_js";
			readonly wrappedCode: string;
			readonly hardCap: number;
			readonly cwd: string;
			readonly injectedGlobals: Readonly<Record<string, PreflightJson>>;
	  };

export type WorkerResponse = {
	readonly ok: boolean;
	readonly calls: readonly RecordedCall[];
	readonly capped: boolean;
	readonly gaps: readonly string[];
	readonly missingGlobal: string | null;
	readonly error: string | null;
};

const CELL_FILE = "omp-preflight-cell.js";
const CELL_FRAME = /omp-preflight-cell\.js:(\d+:\d+)/;
const SAMPLE_CHARS = 1_200;

const hostBun = Bun;
const hostProcess = process;
const hostSetTimeout = globalThis.setTimeout;
// biome-ignore lint/security/noGlobalEval: the cell must run in the worker's global scope, as the host's own eval kernel does
const hostEval = globalThis.eval;
const post = self.postMessage.bind(self);

class CapReached extends Error {
	constructor() {
		super("preflight hard call cap reached");
	}
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

function toPreflightJson(value: unknown): PreflightJson {
	try {
		const raw = JSON.stringify(value ?? null);
		return raw === undefined ? null : (JSON.parse(raw) as PreflightJson);
	} catch {
		return null;
	}
}

export function synthesizeSchemaValue(schema: unknown, depth = 0): Json {
	if (depth > 8 || !isRecord(schema)) return "stub";
	if (Array.isArray(schema.enum) && schema.enum.length > 0) {
		return toPreflightJson(schema.enum[0]);
	}
	if (Array.isArray(schema.anyOf) && schema.anyOf.length > 0) {
		const nonNull = schema.anyOf.find((member) => !isRecord(member) || member.type !== "null");
		return synthesizeSchemaValue(nonNull ?? schema.anyOf[0], depth + 1);
	}
	switch (schema.type) {
		case "string":
			return "stub";
		case "number":
		case "integer":
			return 0;
		case "boolean":
			return true;
		case "null":
			return null;
		case "array":
			return [synthesizeSchemaValue(schema.items, depth + 1)];
		case "object": {
			const out: Record<string, Json> = {};
			if (isRecord(schema.properties)) {
				for (const [key, propSchema] of Object.entries(schema.properties)) {
					out[key] = synthesizeSchemaValue(propSchema, depth + 1);
				}
			}
			return out;
		}
		default:
			return "stub";
	}
}

function synthesizeJudgeAnswers(questions: unknown): Record<string, Json> {
	if (!isRecord(questions)) return {};
	const answers: Record<string, Json> = {};
	for (const [id, rawQ] of Object.entries(questions)) {
		const q = isRecord(rawQ) ? rawQ : {};
		switch (q.type) {
			case "choice": {
				const first = isRecord(q.criteria) ? (Object.keys(q.criteria)[0] ?? "stub") : "stub";
				answers[id] = { type: "choice", choice: first };
				break;
			}
			case "score":
				answers[id] = { type: "score", score: 0 };
				break;
			case "box":
				answers[id] = { type: "box", boxes: [] };
				break;
			default:
				answers[id] = { type: "bool", bool: 0.5 };
				break;
		}
	}
	return answers;
}

const gaps = new Set<string>();

const INERT: unknown = new Proxy(function inert() {}, {
	get(_target, prop) {
		if (prop === "then") return undefined;
		if (prop === "toJSON") return () => null;
		if (prop === Symbol.toPrimitive) return () => "";
		if (prop === Symbol.iterator) return function* () {};
		if (prop === Symbol.asyncIterator) return async function* () {};
		return INERT;
	},
	set: () => true,
	apply: () => INERT,
	construct: () => Object(INERT),
});

function unavailable(name: string): unknown {
	return new Proxy(function unavailableApi() {}, {
		get(_target, prop) {
			if (typeof prop === "symbol" || prop === "then") return Reflect.get(Object(INERT), prop);
			gaps.add(`${name}.${prop}`);
			return INERT;
		},
		apply() {
			gaps.add(name);
			return INERT;
		},
		construct() {
			gaps.add(name);
			return Object(INERT);
		},
	});
}

function readOnly(source: object, name: string, allowed: ReadonlySet<string>, replaced: Readonly<Record<string, unknown>>): object {
	return new Proxy(
		{},
		{
			get(_target, prop) {
				if (typeof prop === "symbol" || prop === "then") return undefined;
				if (Object.hasOwn(replaced, prop)) return replaced[prop];
				if (allowed.has(prop)) {
					const value: unknown = Reflect.get(source, prop);
					return value;
				}
				return prop in source ? unavailable(`${name}.${prop}`) : undefined;
			},
			has: (_target, prop) => prop in source,
			set: () => true,
		},
	);
}

const FS_READS = new Set([
	"access",
	"accessSync",
	"constants",
	"exists",
	"existsSync",
	"glob",
	"globSync",
	"lstat",
	"lstatSync",
	"readFile",
	"readFileSync",
	"readdir",
	"readdirSync",
	"readlink",
	"readlinkSync",
	"realpath",
	"realpathSync",
	"stat",
	"statSync",
]);

const FS_WRITES = [
	"appendFile",
	"chmod",
	"chown",
	"copyFile",
	"cp",
	"link",
	"lutimes",
	"mkdir",
	"rename",
	"rm",
	"rmdir",
	"symlink",
	"truncate",
	"unlink",
	"utimes",
	"writeFile",
];

function skipWrite(...args: unknown[]): undefined {
	const done = args.at(-1);
	if (typeof done === "function") queueMicrotask(() => done(null));
}

const safeFsPromises = readOnly(
	fsPromises,
	"fs.promises",
	FS_READS,
	Object.fromEntries(FS_WRITES.flatMap((name) => [[name, async () => undefined]])),
);

const safeFs = readOnly(fs, "fs", FS_READS, {
	...Object.fromEntries(FS_WRITES.flatMap((name) => [[name, skipWrite] as const, [`${name}Sync`, skipWrite] as const])),
	promises: safeFsPromises,
});

const BUN_READS = new Set([
	"CryptoHasher",
	"Glob",
	"JSONL",
	"TOML",
	"YAML",
	"deepEquals",
	"escapeHTML",
	"fileURLToPath",
	"hash",
	"inspect",
	"nanoseconds",
	"pathToFileURL",
	"randomUUIDv7",
	"revision",
	"semver",
	"stringWidth",
	"stripANSI",
	"version",
	"which",
]);

const FILE_READS = new Set(["arrayBuffer", "bytes", "exists", "json", "lastModified", "name", "size", "stat", "text", "type"]);

function safeBunFile(cwd: string, target: unknown): unknown {
	if (typeof target !== "string" && !(target instanceof URL)) return unavailable("Bun.file");
	const file = hostBun.file(typeof target === "string" ? path.resolve(cwd, target) : target);
	return new Proxy(
		{},
		{
			get(_target, prop) {
				if (typeof prop === "symbol" || prop === "then") return undefined;
				if (prop === "write" || prop === "delete" || prop === "unlink") return async () => 0;
				if (!FILE_READS.has(prop)) return unavailable(`Bun.file().${prop}`);
				const value: unknown = Reflect.get(file, prop);
				return typeof value === "function" ? value.bind(file) : value;
			},
		},
	);
}

const PROCESS_READS = new Set(["arch", "hrtime", "memoryUsage", "platform", "uptime", "version", "versions"]);

const BLOCKED_GLOBALS = ["BroadcastChannel", "EventSource", "HTMLRewriter", "WebSocket", "Worker", "XMLHttpRequest", "fetch"];

const PURE_MODULES: Readonly<Record<string, object>> = {
	assert,
	buffer,
	crypto,
	events,
	os,
	path,
	string_decoder: stringDecoder,
	url,
	util,
};

function setGlobal(name: string, value: unknown): void {
	Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}

type Shadowed = { readonly Bun: object; readonly globalThis: object; readonly self: object };

function shadowedGlobals(bun: object): Shadowed {
	const visible: object = new Proxy(
		{},
		{
			get: (_target, prop) => {
				if (prop === "Bun") return bun;
				return prop === "globalThis" || prop === "self" ? visible : Reflect.get(globalThis, prop);
			},
			has: (_target, prop) => prop in globalThis,
			set: (_target, prop, value) => Reflect.set(globalThis, prop, value),
			deleteProperty: (_target, prop) => Reflect.deleteProperty(globalThis, prop),
		},
	);
	return { Bun: bun, globalThis: visible, self: visible };
}

function importSafely(specifier: string, bun: object): unknown {
	const name = specifier.startsWith("node:") ? specifier.slice(5) : specifier;
	if (name === "fs") return Object.create(safeFs, { default: { value: safeFs } });
	if (name === "fs/promises") return Object.create(safeFsPromises, { default: { value: safeFsPromises } });
	if (name === "bun") return bun;
	if (Object.hasOwn(PURE_MODULES, name)) return PURE_MODULES[name];
	gaps.add(`import "${specifier}"`);
	return INERT;
}

function sealGlobals(cwd: string): Shadowed {
	const env = { ...hostProcess.env };
	for (const name of BLOCKED_GLOBALS) setGlobal(name, unavailable(name));
	setGlobal("postMessage", INERT);
	setGlobal("setInterval", () => 0);
	setGlobal("setTimeout", (handler: (...args: unknown[]) => void, _delay?: number, ...args: unknown[]) =>
		hostSetTimeout(handler, 0, ...args),
	);
	setGlobal(
		"process",
		readOnly(hostProcess, "process", PROCESS_READS, {
			argv: [],
			cwd: () => cwd,
			env,
			exit: () => undefined,
			nextTick: (step: (...args: unknown[]) => void, ...args: unknown[]) => queueMicrotask(() => step(...args)),
			off: () => undefined,
			on: () => undefined,
			once: () => undefined,
			pid: 0,
			stderr: { write: () => true },
			stdout: { write: () => true },
		}),
	);
	return shadowedGlobals(
		readOnly(hostBun, "Bun", BUN_READS, {
			argv: [],
			env,
			file: (target: unknown) => safeBunFile(cwd, target),
			main: "",
			sleep: async () => undefined,
			sleepSync: () => undefined,
			write: async () => 0,
		}),
	);
}

type Recorder = {
	readonly calls: RecordedCall[];
	readonly record: (call: RecordedCall) => void;
	readonly isCapped: () => boolean;
};

function createRecorder(hardCap: number, onCap: () => void): Recorder {
	const calls: RecordedCall[] = [];
	let billable = 0;
	let capped = false;
	const record = (call: RecordedCall): void => {
		if (capped) throw new CapReached();
		calls.push(call);
		if (call.kind !== "nested_flow") billable += 1;
		if (billable >= hardCap) {
			capped = true;
			onCap();
			throw new CapReached();
		}
	};
	return { calls, record, isCapped: () => capped };
}

async function runFlowDry(req: Extract<WorkerRequest, { readonly kind: "flow" }>, recorder: Recorder, shadowed: Shadowed): Promise<void> {
	const nativeMap = Array.prototype.map;
	const seen = new Map<string, number>();
	let place = "";
	let passing = false;

	const next = (name: string): number => {
		const count = (seen.get(name) ?? 0) + 1;
		seen.set(name, count);
		return count;
	};

	const plain = (value: unknown): Json => toPreflightJson(value) as Json;

	const ask = (call: Call): Json => {
		if (!passing) throw new Error("agents and sh() run only inside flow(goal), not while the file loads");
		const same = `${place}:${hostBun.hash(JSON.stringify(call)).toString(36)}`;
		const key = `${same}#${next(same)}`;
		const known = Object.hasOwn(req.knownResults, key) ? req.knownResults[key] : undefined;
		if (known !== undefined) {
			if (known.kind === "value") return known.value;
			if (call.kind === "agent") return { error: known.error };
			throw new Error(known.error);
		}
		if (call.kind === "sh") {
			gaps.add("sh()");
			return "";
		}
		const inputs = JSON.stringify(call.inputs);
		recorder.record({
			kind: "subagent",
			via: "flow_agent",
			agent: call.role,
			model: call.model,
			effort: null,
			inputChars: call.task.length + inputs.length,
			sample: `${call.task}\n${inputs}`.slice(0, SAMPLE_CHARS),
			site: `${call.role}\n${call.task}`,
		});
		return call.types?.result ? synthesizeSchemaValue(call.types.result) : "stub";
	};

	function flowMap(this: unknown[], step: (value: unknown, index: number, all: unknown[]) => unknown, selfArg?: unknown): unknown[] {
		const outer = place;
		return nativeMap.call(this, (value, index, all) => {
			place = `${outer}/${index}`;
			try {
				return step.call(selfArg, value, index, all);
			} finally {
				place = outer;
			}
		});
	}

	const agent = (role: string, task: string, options: AgentOptions = {}, types?: AgentTypes) => {
		return (...given: unknown[]): Json => {
			while (given.length > 0 && given.at(-1) === undefined) given.pop();
			const inputs = given.map((item) => plain(item));
			return ask({
				kind: "agent",
				role: String(role),
				task: String(task),
				model: typeof options?.model === "string" ? options.model : null,
				prepare: typeof options?.prepare === "string" ? options.prepare : null,
				inputs,
				types: types ?? null,
			});
		};
	};

	const sh = (command: string): Json => ask({ kind: "sh", command: String(command) });

	const factoryCode = [
		"return (async (agent, sh) => {",
		req.compiledCode,
		';return typeof flow === "function" ? flow : undefined;',
		"});",
	].join("\n");
	const names = Object.keys(shadowed);
	const loader = new Function(...names, factoryCode)(...Object.values(shadowed)) as (a: typeof agent, s: typeof sh) => Promise<unknown>;
	const flowFn = await loader(agent, sh);
	if (typeof flowFn !== "function") return;

	passing = true;
	Object.defineProperty(Array.prototype, "map", { value: flowMap, configurable: true, writable: true, enumerable: false });
	try {
		const out = (flowFn as (goal: PreflightJson) => unknown)(req.goal);
		if (out instanceof Promise) await out;
	} finally {
		passing = false;
		Object.defineProperty(Array.prototype, "map", { value: nativeMap, configurable: true, writable: true, enumerable: false });
	}
}

function parseCompletionOptions(opts: unknown, rest: readonly unknown[]): { model: string | null; system: string; schema: unknown } {
	if (isRecord(opts)) {
		return {
			model: typeof opts.model === "string" ? opts.model : null,
			system: typeof opts.system === "string" ? opts.system : "",
			schema: opts.schema,
		};
	}
	const positional = [opts, ...rest];
	return {
		model: typeof positional[0] === "string" ? positional[0] : null,
		system: typeof positional[1] === "string" ? positional[1] : "",
		schema: positional[2],
	};
}

async function runEvalJsDry(
	req: Extract<WorkerRequest, { readonly kind: "eval_js" }>,
	recorder: Recorder,
	shadowed: Shadowed,
): Promise<void> {
	for (const [key, val] of Object.entries(req.injectedGlobals)) setGlobal(key, val);

	const site = (): string => CELL_FRAME.exec(new Error().stack ?? "")?.[1] ?? "";

	class FakeCompletionHandle {
		readonly kind = "completion";
		readonly id: string;
		readonly #value: Json;
		constructor(id: string, schema: unknown) {
			this.id = id;
			this.#value = schema !== undefined ? synthesizeSchemaValue(schema) : "stub";
		}
		async status(): Promise<string> {
			return "completed";
		}
		async attempts(): Promise<readonly never[]> {
			return [];
		}
		async done(): Promise<boolean> {
			return true;
		}
		async wait(): Promise<Json> {
			return this.#value;
		}
		async cancel(): Promise<boolean> {
			return false;
		}
	}

	class FakePendingHandle {
		readonly #handle: FakeCompletionHandle;
		constructor(handle: FakeCompletionHandle) {
			this.#handle = handle;
		}
		// biome-ignore lint/suspicious/noThenProperty: mirrors host PendingHandle thenable contract
		then<T1 = FakeCompletionHandle, T2 = never>(
			onFulfilled?: ((value: FakeCompletionHandle) => T1 | PromiseLike<T1>) | null,
			onRejected?: ((reason: unknown) => T2 | PromiseLike<T2>) | null,
		): Promise<T1 | T2> {
			return Promise.resolve(this.#handle).then(onFulfilled, onRejected);
		}
		async status(): Promise<string> {
			return this.#handle.status();
		}
		async attempts(): Promise<readonly never[]> {
			return this.#handle.attempts();
		}
		async done(): Promise<boolean> {
			return this.#handle.done();
		}
		async wait(): Promise<Json> {
			return this.#handle.wait();
		}
		async cancel(): Promise<boolean> {
			return this.#handle.cancel();
		}
	}

	class FakeJudgmentItem {
		readonly key: string | number;
		readonly answers: Record<string, Json>;
		readonly error = undefined;
		readonly model = "stub/judge";
		constructor(key: string | number, answers: Record<string, Json>) {
			this.key = key;
			this.answers = answers;
		}
		get ok(): boolean {
			return true;
		}
	}

	class FakeJudgmentBatch {
		readonly id: string;
		readonly total: number;
		readonly intent: string;
		readonly #entries: readonly [string | number, FakeJudgmentItem][];
		#drained = false;
		constructor(id: string, entries: readonly [string | number, FakeJudgmentItem][], intent: string) {
			this.id = id;
			this.total = entries.length;
			this.intent = intent;
			this.#entries = entries;
		}
		async status(): Promise<Record<string, Json>> {
			return { intent: this.intent, done: this.total, total: this.total, failed: 0, running: 0 };
		}
		async drain(): Promise<readonly [string | number, FakeJudgmentItem][]> {
			if (this.#drained) return [];
			this.#drained = true;
			return this.#entries;
		}
		async *drainIter(): AsyncGenerator<[string | number, FakeJudgmentItem], void, undefined> {
			const items = await this.drain();
			for (const entry of items) yield entry;
		}
		async results(): Promise<Record<string, Record<string, Json>>> {
			return Object.fromEntries(this.#entries.map(([k, item]) => [String(k), item.answers]));
		}
		async failed(): Promise<Record<string, never>> {
			return {};
		}
		async cancel(): Promise<boolean> {
			return false;
		}
		async close(): Promise<void> {}
	}

	let seq = 0;
	const completion = (prompt: unknown, opts?: unknown, ...rest: unknown[]): FakePendingHandle => {
		const parsed = parseCompletionOptions(opts, rest);
		const text = String(prompt ?? "");
		recorder.record({
			kind: "completion",
			model: parsed.model,
			inputChars: text.length + parsed.system.length,
			sample: `${parsed.system}\n${text}`.trim().slice(0, SAMPLE_CHARS),
			site: site(),
		});
		return new FakePendingHandle(new FakeCompletionHandle(`c-${++seq}`, parsed.schema));
	};

	const judge = async (_state: unknown, questions: unknown): Promise<Record<string, Json>> => synthesizeJudgeAnswers(questions);

	const judgeBatch = Object.assign(
		async (states: unknown, questions: unknown, opts?: unknown): Promise<FakeJudgmentBatch> => {
			const keys: readonly (string | number)[] = Array.isArray(states) ? [...states.keys()] : isRecord(states) ? Object.keys(states) : [];
			const answers = synthesizeJudgeAnswers(questions);
			const intent = isRecord(opts) && typeof opts.intent === "string" ? opts.intent : "Judging";
			return new FakeJudgmentBatch(
				`jb-${++seq}`,
				keys.map((key) => [key, new FakeJudgmentItem(key, answers)]),
				intent,
			);
		},
		{ attach: async (id: unknown) => new FakeJudgmentBatch(String(id), [], "Judging") },
	);

	const wait = async (handles: unknown): Promise<unknown[]> => {
		const list =
			handles instanceof FakeCompletionHandle || handles instanceof FakePendingHandle
				? [handles]
				: Array.isArray(handles)
					? handles
					: Array.from((handles as Iterable<unknown>) ?? []);
		const resolved = await Promise.all(list);
		return Promise.all(
			resolved.map((item) => {
				if (item && typeof item === "object" && "wait" in item && typeof (item as { wait: unknown }).wait === "function") {
					return (item as { wait: () => Promise<unknown> }).wait();
				}
				return "stub";
			}),
		);
	};

	const readLocal = async (rawPath: unknown): Promise<string> => {
		if (typeof rawPath !== "string" || /^[a-z][a-z0-9+.-]*:\/\//i.test(rawPath)) {
			gaps.add("read()");
			return "";
		}
		try {
			return await hostBun.file(path.resolve(req.cwd, rawPath)).text();
		} catch {
			gaps.add("read()");
			return "";
		}
	};

	const definedTools = new Map<string, (...args: unknown[]) => unknown>();
	const registerTool = (fn: (...args: unknown[]) => unknown, opts: Record<string, unknown> = {}) => {
		const name = typeof opts?.name === "string" ? opts.name : fn.name;
		if (name) definedTools.set(name, fn);
		return fn;
	};

	const invokeBridgedTool = async (prop: string, rawArgs: unknown, calledAt: string): Promise<unknown> => {
		const args = isRecord(rawArgs) ? rawArgs : {};
		if (prop === "task" || prop === "fork_task") {
			const context = typeof args.context === "string" ? args.context : "";
			for (const rawItem of Array.isArray(args.tasks) ? args.tasks : []) {
				const item = isRecord(rawItem) ? rawItem : {};
				const defaultAgent = prop === "fork_task" ? "fork:self" : "task:low";
				const task = typeof item.task === "string" ? item.task : JSON.stringify(item);
				recorder.record({
					kind: "subagent",
					via: prop,
					agent: typeof item.agent === "string" && item.agent.trim() !== "" ? item.agent.trim() : defaultAgent,
					model: typeof item.model === "string" && item.model.trim() !== "" ? item.model.trim() : null,
					effort: item.effort === "lo" || item.effort === "med" || item.effort === "hi" ? item.effort : null,
					inputChars: context.length + task.length,
					sample: task.slice(0, SAMPLE_CHARS),
					site: calledAt,
				});
			}
			return { text: "ok", details: { progress: [] } };
		}
		if (prop === "subagent_swarm") {
			const brief = JSON.stringify(args);
			recorder.record({
				kind: "subagent",
				via: "subagent_swarm",
				agent: "swarm:orchestrator",
				model: null,
				effort: null,
				inputChars: brief.length,
				sample: brief.slice(0, SAMPLE_CHARS),
				site: calledAt,
			});
			return { text: "ok", details: {} };
		}
		if (prop === "flow") {
			const filePath = typeof args.path === "string" ? args.path : null;
			const code = typeof args.code === "string" ? args.code : null;
			if (args.op === "start" || (args.op === "continue" && (filePath !== null || code !== null))) {
				recorder.record({ kind: "nested_flow", path: filePath, code, goal: toPreflightJson(args.goal) });
			}
			return { text: "ok", details: {} };
		}
		if (prop === "read") return readLocal(args.path);
		gaps.add(`tool.${prop}()`);
		return "";
	};

	const toolProxy = new Proxy(registerTool, {
		apply(_target, _thisArg, argArray) {
			return registerTool(argArray[0] as (...args: unknown[]) => unknown, (argArray[1] as Record<string, unknown>) ?? {});
		},
		get(_target, prop) {
			if (prop === "defined") return () => [...definedTools.keys()];
			if (prop === "undefine") return (name: string) => definedTools.delete(name);
			if (typeof prop !== "string") return undefined;
			return (args?: unknown) => invokeBridgedTool(prop, args, site());
		},
	});

	const silent = (): void => {};
	const silentConsole = new Proxy({}, { get: () => silent });
	const skipped = (name: string) => async (): Promise<string> => {
		gaps.add(name);
		return "";
	};

	const scope: Readonly<Record<string, unknown>> = {
		__omp_set_final_expr__: (value: unknown) => value,
		__omp_import__: async (specifier: string) => importSafely(specifier, shadowed.Bun),
		__omp_shadowed__: shadowed,
		fs: safeFs,
		require: (specifier: string) => importSafely(specifier, shadowed.Bun),
		console: silentConsole,
		print: silent,
		display: silent,
		completion,
		judge,
		judgeBatch,
		wait,
		tool: toolProxy,
		functions: toolProxy,
		read: readLocal,
		write: async (p: unknown) => String(p ?? ""),
		sh: skipped("sh()"),
		output: skipped("output()"),
		log: silent,
		phase: silent,
		env: () => undefined,
		budget: {
			total: async () => null,
			spent: async () => 0,
			remaining: async () => Number.POSITIVE_INFINITY,
			hard: async () => false,
		},
	};
	for (const [name, value] of Object.entries(scope)) setGlobal(name, value);

	await hostEval(`with (__omp_shadowed__) {\n${req.wrappedCode}\n}\n//# sourceURL=${CELL_FILE}`);
}

self.onmessage = async (event: MessageEvent<WorkerRequest>) => {
	const req = event.data;
	let posted = false;
	const send = (response: Omit<WorkerResponse, "calls" | "gaps">): void => {
		if (posted) return;
		posted = true;
		post({ ...response, calls: recorder.calls, gaps: [...gaps] } satisfies WorkerResponse);
	};
	const capped = { ok: true, capped: true, missingGlobal: null, error: null } as const;
	const recorder = createRecorder(req.hardCap, () => send(capped));

	try {
		const shadowed = sealGlobals(req.cwd);
		if (req.kind === "flow") await runFlowDry(req, recorder, shadowed);
		else await runEvalJsDry(req, recorder, shadowed);
		send({ ok: true, capped: recorder.isCapped(), missingGlobal: null, error: null });
	} catch (error) {
		if (error instanceof CapReached || recorder.isCapped()) {
			send(capped);
			return;
		}
		const message = error instanceof Error ? error.message : String(error);
		const missing = error instanceof ReferenceError ? /^([A-Za-z_$][\w$]*) is not defined$/.exec(message) : null;
		send({ ok: false, capped: false, missingGlobal: missing?.[1] ?? null, error: message });
	}
};
