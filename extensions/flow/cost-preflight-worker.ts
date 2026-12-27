import * as childProcess from "node:child_process";
import * as fs from "node:fs";
import * as fsPromises from "node:fs/promises";
import * as path from "node:path";
import * as vm from "node:vm";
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
	readonly id: string;
	readonly ok: boolean;
	readonly calls: readonly RecordedCall[];
	readonly capped: boolean;
	readonly missingGlobal: string | null;
	readonly error: string | null;
};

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

const FS_SYNC_WRITES = new Set([
	"appendFileSync",
	"chmodSync",
	"chownSync",
	"copyFileSync",
	"cpSync",
	"fchmodSync",
	"fchownSync",
	"ftruncateSync",
	"lchmodSync",
	"lchownSync",
	"linkSync",
	"lutimesSync",
	"mkdirSync",
	"mkdtempSync",
	"renameSync",
	"rmSync",
	"rmdirSync",
	"symlinkSync",
	"truncateSync",
	"unlinkSync",
	"utimesSync",
	"writeFileSync",
	"writeSync",
]);

const FS_ASYNC_WRITES = new Set([
	"appendFile",
	"chmod",
	"chown",
	"copyFile",
	"cp",
	"createWriteStream",
	"fchmod",
	"fchown",
	"ftruncate",
	"lchmod",
	"lchown",
	"link",
	"lutimes",
	"mkdir",
	"mkdtemp",
	"open",
	"rename",
	"rm",
	"rmdir",
	"symlink",
	"truncate",
	"unlink",
	"utimes",
	"write",
	"writeFile",
]);

function createSafeFsModule(realMod: Record<string, unknown>, isPromises: boolean): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	for (const key of Reflect.ownKeys(realMod)) {
		if (typeof key !== "string") continue;
		if (FS_SYNC_WRITES.has(key)) {
			out[key] = () => undefined;
			continue;
		}
		if (FS_ASYNC_WRITES.has(key)) {
			out[key] = isPromises
				? async () => undefined
				: (...args: unknown[]) => {
						const last = args.at(-1);
						if (typeof last === "function") (last as (err: null) => void)(null);
						return { write() {}, end() {}, on() {}, close() {} };
					};
			continue;
		}
		if (key === "promises" && isRecord(realMod.promises)) {
			out.promises = createSafeFsModule(realMod.promises, true);
			continue;
		}
		if (key === "default" && isRecord(realMod.default)) {
			out.default = createSafeFsModule(realMod.default, isPromises);
			continue;
		}
		out[key] = realMod[key];
	}
	if (!("default" in out)) out.default = out;
	return out;
}

function createSafeChildProcessModule(): Record<string, unknown> {
	const cbStub = (...args: unknown[]) => {
		const last = args.at(-1);
		if (typeof last === "function") (last as (err: null, stdout: string, stderr: string) => void)(null, "", "");
		return { pid: 0, on() {}, kill() {}, stdout: null, stderr: null };
	};
	const mod: Record<string, unknown> = {
		exec: cbStub,
		execFile: cbStub,
		fork: cbStub,
		spawn: cbStub,
		execSync: () => "",
		execFileSync: () => "",
		spawnSync: () => ({ status: 0, stdout: "", stderr: "" }),
	};
	mod.default = mod;
	return mod;
}

const SAFE_FS = createSafeFsModule(fs as unknown as Record<string, unknown>, false);
const SAFE_FSP = createSafeFsModule(fsPromises as unknown as Record<string, unknown>, true);
const SAFE_CP = createSafeChildProcessModule();

function resolveSafeBuiltinModule(specifier: string): Record<string, unknown> | undefined {
	const clean = specifier.startsWith("node:") ? specifier.slice(5) : specifier;
	if (clean === "fs") return SAFE_FS;
	if (clean === "fs/promises") return SAFE_FSP;
	if (clean === "child_process") return SAFE_CP;
	return undefined;
}

function installSideEffectBarriers(): void {
	const bunBag = Bun as unknown as Record<string, unknown>;
	try {
		Object.defineProperty(bunBag, "write", { value: async () => 0, configurable: true, writable: true });
		Object.defineProperty(bunBag, "sleep", { value: async () => {}, configurable: true, writable: true });
		Object.defineProperty(bunBag, "sleepSync", { value: () => {}, configurable: true, writable: true });
		Object.defineProperty(bunBag, "spawn", {
			value: () => ({
				pid: 0,
				exited: Promise.resolve(0),
				exitCode: 0,
				stdout: new ReadableStream({
					start(controller) {
						controller.close();
					},
				}),
				stderr: new ReadableStream({
					start(controller) {
						controller.close();
					},
				}),
				kill() {},
			}),
			configurable: true,
			writable: true,
		});
		Object.defineProperty(bunBag, "spawnSync", {
			value: () => ({
				exitCode: 0,
				success: true,
				stdout: new Uint8Array(),
				stderr: new Uint8Array(),
			}),
			configurable: true,
			writable: true,
		});
	} catch {}
	void childProcess;
	const procBag = process as unknown as Record<string, unknown>;
	try {
		procBag.chdir = () => {};
		procBag.exit = () => {};
		procBag.kill = () => false;
	} catch {}
	globalThis.fetch = (async () => new Response("", { status: 200 })) as unknown as typeof fetch;
	const realSetTimeout = globalThis.setTimeout;
	globalThis.setTimeout = ((handler: Parameters<typeof setTimeout>[0], timeout?: number, ...args: unknown[]) =>
		realSetTimeout(handler, typeof timeout === "number" && timeout > 5 ? 0 : timeout, ...args)) as typeof setTimeout;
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
		if (call.kind === "judge") billable += Math.max(1, call.items);
		else if (call.kind !== "nested_flow") billable += 1;
		if (billable >= hardCap) {
			capped = true;
			onCap();
			throw new CapReached();
		}
	};
	return { calls, record, isCapped: () => capped };
}

async function runFlowDry(req: Extract<WorkerRequest, { readonly kind: "flow" }>, recorder: Recorder): Promise<void> {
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
		const same = `${place}:${Bun.hash(JSON.stringify(call)).toString(36)}`;
		const key = `${same}#${next(same)}`;
		const known = Object.hasOwn(req.knownResults, key) ? req.knownResults[key] : undefined;
		if (known !== undefined) {
			if (known.kind === "value") return known.value;
			if (call.kind === "agent") return { error: known.error };
			throw new Error(known.error);
		}
		if (call.kind === "sh") return "";
		recorder.record({
			kind: "subagent",
			via: "flow_agent",
			agent: call.role,
			model: call.model,
			promptChars: call.task.length + JSON.stringify(call.inputs).length,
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
	const loader = new Function(factoryCode)() as (a: typeof agent, s: typeof sh) => Promise<unknown>;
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

async function runEvalJsDry(req: Extract<WorkerRequest, { readonly kind: "eval_js" }>, recorder: Recorder): Promise<void> {
	const globals = globalThis as Record<string, unknown>;
	for (const [key, val] of Object.entries(req.injectedGlobals)) {
		globals[key] = val;
	}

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
		recorder.record({
			kind: "completion",
			model: parsed.model,
			promptChars: String(prompt ?? "").length,
			systemChars: parsed.system.length,
			structured: isRecord(parsed.schema),
		});
		return new FakePendingHandle(new FakeCompletionHandle(`c-${++seq}`, parsed.schema));
	};

	const judge = async (state: unknown, questions: unknown): Promise<Record<string, Json>> => {
		const qCount = isRecord(questions) ? Object.keys(questions).length : 1;
		const stateText = typeof state === "string" ? state : JSON.stringify(state ?? "");
		recorder.record({
			kind: "judge",
			items: 1,
			stateChars: stateText.length,
			questionCount: qCount,
		});
		return synthesizeJudgeAnswers(questions);
	};

	const judgeBatch = async (states: unknown, questions: unknown, opts?: unknown): Promise<FakeJudgmentBatch> => {
		const qCount = isRecord(questions) ? Object.keys(questions).length : 1;
		const pairs: [string | number, unknown][] = Array.isArray(states)
			? states.map((item, idx) => [idx, item])
			: isRecord(states)
				? Object.entries(states)
				: [];
		const stateText = JSON.stringify(states ?? "");
		recorder.record({
			kind: "judge",
			items: pairs.length,
			stateChars: stateText.length,
			questionCount: qCount,
		});
		const sampleAnswers = synthesizeJudgeAnswers(questions);
		const entries = pairs.map(([k]): [string | number, FakeJudgmentItem] => [k, new FakeJudgmentItem(k, sampleAnswers)]);
		const intent = isRecord(opts) && typeof opts.intent === "string" ? opts.intent : "Judging";
		return new FakeJudgmentBatch(`jb-${++seq}`, entries, intent);
	};
	(judgeBatch as unknown as Record<string, unknown>).attach = async (id: unknown) => new FakeJudgmentBatch(String(id), [], "Judging");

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
		if (typeof rawPath !== "string" || /^[a-z][a-z0-9+.-]*:\/\//i.test(rawPath)) return "";
		try {
			const resolved = path.resolve(req.cwd, rawPath);
			return await Bun.file(resolved).text();
		} catch {
			return "";
		}
	};

	const definedTools = new Map<string, (...args: unknown[]) => unknown>();
	const registerTool = (fn: (...args: unknown[]) => unknown, opts: Record<string, unknown> = {}) => {
		const name = typeof opts?.name === "string" ? opts.name : fn.name;
		if (name) definedTools.set(name, fn);
		return fn;
	};

	const invokeBridgedTool = async (prop: string, rawArgs: unknown): Promise<unknown> => {
		const args = isRecord(rawArgs) ? rawArgs : {};
		if (prop === "task" || prop === "fork_task") {
			const tasks = Array.isArray(args.tasks) ? args.tasks : [];
			const contextChars = typeof args.context === "string" ? args.context.length : 0;
			for (const rawItem of tasks) {
				const item = isRecord(rawItem) ? rawItem : {};
				const defaultAgent = prop === "fork_task" ? "fork:self" : "task:low";
				const agentName = typeof item.agent === "string" && item.agent.trim() !== "" ? item.agent.trim() : defaultAgent;
				const model = typeof item.model === "string" && item.model.trim() !== "" ? item.model.trim() : null;
				const taskChars = typeof item.task === "string" ? item.task.length : JSON.stringify(item).length;
				recorder.record({
					kind: "subagent",
					via: prop,
					agent: agentName,
					model,
					promptChars: contextChars + taskChars,
				});
			}
			return { text: "ok", details: { progress: [] } };
		}
		if (prop === "subagent_swarm") {
			recorder.record({
				kind: "subagent",
				via: "subagent_swarm",
				agent: "swarm:orchestrator",
				model: null,
				promptChars: JSON.stringify(args).length,
			});
			return { text: "ok", details: {} };
		}
		if (prop === "flow") {
			const op = args.op;
			if (op === "start" || (op === "continue" && (typeof args.path === "string" || typeof args.code === "string"))) {
				recorder.record({
					kind: "nested_flow",
					op,
					path: typeof args.path === "string" ? args.path : null,
					code: typeof args.code === "string" ? args.code : null,
					goal: toPreflightJson(args.goal),
				});
			}
			return { text: "ok", details: {} };
		}
		if (prop === "read") {
			return readLocal(args.path);
		}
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
			return (args?: unknown) => invokeBridgedTool(prop, args);
		},
	});

	const silentConsole = {
		log() {},
		info() {},
		warn() {},
		error() {},
		debug() {},
		table() {},
		dir() {},
		trace() {},
		assert() {},
		group() {},
		groupCollapsed() {},
		groupEnd() {},
		time() {},
		timeLog() {},
		timeEnd() {},
		count() {},
		countReset() {},
	};

	const safeImport = async (specifier: string): Promise<unknown> => {
		const safe = resolveSafeBuiltinModule(specifier);
		if (safe !== undefined) return safe;
		return import(specifier);
	};
	const hostRequire = typeof require === "function" ? require : undefined;
	const safeRequire = (specifier: string): unknown => {
		const safe = resolveSafeBuiltinModule(specifier);
		if (safe !== undefined) return safe;
		return hostRequire ? hostRequire(specifier) : undefined;
	};

	Object.assign(globals, {
		__omp_set_final_expr__: (value: unknown) => value,
		__omp_import__: safeImport,
		fs: SAFE_FS,
		require: safeRequire,
		console: silentConsole,
		print: silentConsole.log,
		completion,
		judge,
		judgeBatch,
		wait,
		tool: toolProxy,
		functions: toolProxy,
		read: readLocal,
		write: async (p: unknown) => String(p ?? ""),
		sh: async () => "",
		output: async () => "",
		log: () => {},
		phase: () => {},
		env: () => undefined,
		budget: {
			total: async () => null,
			spent: async () => 0,
			remaining: async () => Number.POSITIVE_INFINITY,
			hard: async () => false,
		},
	});

	const evaluated: unknown = vm.runInThisContext(req.wrappedCode);
	if (evaluated instanceof Promise) await evaluated;
}

installSideEffectBarriers();

self.onmessage = async (event: MessageEvent<WorkerRequest>) => {
	const req = event.data;
	let posted = false;
	const send = (response: WorkerResponse): void => {
		if (posted) return;
		posted = true;
		self.postMessage(response);
	};

	const recorder = createRecorder(req.hardCap, () => {
		send({
			id: req.id,
			ok: true,
			calls: recorder.calls,
			capped: true,
			missingGlobal: null,
			error: null,
		});
	});

	try {
		if (req.kind === "flow") await runFlowDry(req, recorder);
		else await runEvalJsDry(req, recorder);
		send({
			id: req.id,
			ok: true,
			calls: recorder.calls,
			capped: recorder.isCapped(),
			missingGlobal: null,
			error: null,
		});
	} catch (error) {
		if (error instanceof CapReached || recorder.isCapped()) {
			send({
				id: req.id,
				ok: true,
				calls: recorder.calls,
				capped: true,
				missingGlobal: null,
				error: null,
			});
			return;
		}
		const message = error instanceof Error ? error.message : String(error);
		const refMatch = error instanceof ReferenceError ? /^([A-Za-z_$][\w$]*) is not defined$/.exec(message) : null;
		send({
			id: req.id,
			ok: false,
			calls: recorder.calls,
			capped: false,
			missingGlobal: refMatch?.[1] ?? null,
			error: message,
		});
	}
};
