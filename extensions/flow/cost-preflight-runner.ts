import { randomUUID } from "node:crypto";
import { z } from "@oh-my-pi/omptype/zod";
import type { AgentSession, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { hasLiveVmContext, wrapCode } from "@oh-my-pi/pi-coding-agent/eval/js/context-manager";
import jsBackend, { resolveJsKernelIdentity } from "@oh-my-pi/pi-coding-agent/eval/js/index";
import { livePythonKernelsOwnedBy } from "@oh-my-pi/pi-coding-agent/eval/py/executor";
import { resolveExplicitPythonRuntime, resolvePythonRuntime, settingsPythonEnv } from "@oh-my-pi/pi-coding-agent/eval/py/runtime";
import { cfgPythonInterpreter } from "@oh-my-pi/pi-coding-agent/eval/settings";
import { callerSession } from "../_shared/caller-session.ts";
import {
	type BillableCall,
	createPreflightPricer,
	effectivePreflightLimits,
	evaluatePreflightLedger,
	type PreflightJson,
	type PreflightVerdict,
	preflightHardCallCap,
	preflightJsonSchema,
	type RecordedCall,
	readPreflightSettings,
	recordedCallSchema,
} from "../_shared/cost-preflight.ts";
import { normalizePython } from "../_shared/eval-python.ts";
import type { WorkerRequest, WorkerResponse } from "./cost-preflight-worker.ts";
import type { Load, LoadTarget } from "./eval-guard.ts";
import type { Json, Known } from "./kernel.ts";
import { compileFlow } from "./types.ts";

const DRY_RUN_TIMEOUT_MS = 2_500;
const MAX_MISSING_GLOBAL_RETRIES = 3;
const PY_MARKER = "__OMP_PREFLIGHT_JSON__";

const CONTROLLED_EVAL_TOKEN =
	/\b(?:completion|judge|judge_batch|judgeBatch|task|fork_task|subagent_swarm|flow|getattr|globals|eval|exec|Reflect)\b|(?:tool|functions|globalThis)\s*\[/;

const STANDALONE_LOAD = /^%load(?:[ \t]+([^\r\n]*))?$/;

const pyReplySchema = z.object({
	ok: z.boolean(),
	calls: z.array(recordedCallSchema),
	capped: z.boolean(),
	missingGlobal: z.string().nullable(),
	error: z.string().nullable(),
});

type DryRunResult = z.infer<typeof pyReplySchema>;

const PY_DRIVER = `
import ast
import asyncio
import builtins
import io
import json
import os
import pathlib
import shutil
import subprocess
import sys
import time
import urllib.request

_REAL_STDOUT = sys.__stdout__
_REAL_OPEN = builtins.open
_REAL_IO_OPEN = io.open
_REAL_OS_OPEN = os.open
_MARKER = ${JSON.stringify(PY_MARKER)}

def _run_preflight():
    payload = json.loads(sys.stdin.read())
    code = payload["code"]
    cwd = payload["cwd"]
    hard_cap = int(payload["hardCap"])
    injected = payload.get("injectedGlobals") or {}

    try:
        os.chdir(cwd)
    except Exception:
        pass
    if cwd not in sys.path:
        sys.path.insert(0, cwd)

    sys.stdout = io.StringIO()
    sys.stderr = io.StringIO()

    def _safe_open(file, mode="r", *args, **kwargs):
        m = str(mode)
        if any(flag in m for flag in ("w", "a", "x", "+")):
            return io.BytesIO() if "b" in m else io.StringIO()
        return _REAL_OPEN(file, mode, *args, **kwargs)

    def _safe_os_open(path, flags, mode=0o777, *args, **kwargs):
        write_mask = getattr(os, "O_WRONLY", 1) | getattr(os, "O_RDWR", 2) | getattr(os, "O_CREAT", 64) | getattr(os, "O_TRUNC", 512) | getattr(os, "O_APPEND", 1024)
        if flags & write_mask:
            return _REAL_OS_OPEN(os.devnull, getattr(os, "O_RDONLY", 0))
        return _REAL_OS_OPEN(path, flags, mode, *args, **kwargs)

    builtins.open = _safe_open
    io.open = _safe_open
    os.open = _safe_os_open

    def _noop(*_a, **_kw):
        return None

    def _noop_zero(*_a, **_kw):
        return 0

    for _name in ("remove", "unlink", "rmdir", "removedirs", "mkdir", "makedirs", "rename", "renames", "replace", "chmod", "symlink", "link", "truncate"):
        if hasattr(os, _name):
            setattr(os, _name, _noop)
    os.system = _noop_zero
    os.popen = lambda *_a, **_kw: io.StringIO()

    for _pname in ("write_text", "write_bytes", "mkdir", "unlink", "rmdir", "touch", "chmod", "rename", "replace", "symlink_to", "hardlink_to"):
        if hasattr(pathlib.Path, _pname):
            setattr(pathlib.Path, _pname, lambda self, *_a, _p=_pname, **_kw: self if _p in ("rename", "replace") else 0)

    for _sname in ("rmtree", "move", "copy", "copy2", "copyfile", "copytree"):
        if hasattr(shutil, _sname):
            setattr(shutil, _sname, _noop)

    class _FakeCompletedProcess:
        def __init__(self, args=None):
            self.args = args
            self.returncode = 0
            self.stdout = ""
            self.stderr = ""
        def check_returncode(self):
            return None

    class _FakePopen:
        def __init__(self, args=None, **_kw):
            self.args = args
            self.returncode = 0
            self.pid = 0
            self.stdin = io.StringIO()
            self.stdout = io.StringIO()
            self.stderr = io.StringIO()
        def communicate(self, *_a, **_kw):
            return ("", "")
        def wait(self, *_a, **_kw):
            return 0
        def poll(self):
            return 0
        def kill(self):
            return None
        def terminate(self):
            return None
        def __enter__(self):
            return self
        def __exit__(self, *_a):
            return False

    subprocess.run = lambda *a, **_kw: _FakeCompletedProcess(a[0] if a else None)
    subprocess.Popen = _FakePopen
    subprocess.call = _noop_zero
    subprocess.check_call = _noop_zero
    subprocess.check_output = lambda *_a, **_kw: ""
    subprocess.getoutput = lambda *_a, **_kw: ""
    subprocess.getstatusoutput = lambda *_a, **_kw: (0, "")
    urllib.request.urlopen = lambda *_a, **_kw: io.BytesIO()
    time.sleep = _noop

    async def _fast_async_sleep(*_a, **_kw):
        return None
    asyncio.sleep = _fast_async_sleep

    class _CapReached(BaseException):
        pass

    calls = []
    state = {"billable": 0, "capped": False, "seq": 0}

    def _record(entry):
        if state["capped"]:
            raise _CapReached()
        calls.append(entry)
        kind = entry["kind"]
        if kind == "judge":
            state["billable"] += max(1, int(entry.get("items") or 0))
        elif kind != "nested_flow":
            state["billable"] += 1
        if state["billable"] >= hard_cap:
            state["capped"] = True
            raise _CapReached()

    def _synth_schema(schema, depth=0):
        if depth > 8 or not isinstance(schema, dict):
            return "stub"
        enum_vals = schema.get("enum")
        if isinstance(enum_vals, list) and len(enum_vals) > 0:
            return enum_vals[0]
        any_of = schema.get("anyOf")
        if isinstance(any_of, list) and len(any_of) > 0:
            chosen = next((m for m in any_of if not isinstance(m, dict) or m.get("type") != "null"), any_of[0])
            return _synth_schema(chosen, depth + 1)
        t = schema.get("type")
        if t == "string":
            return "stub"
        if t in ("number", "integer"):
            return 0
        if t == "boolean":
            return True
        if t == "null":
            return None
        if t == "array":
            return [_synth_schema(schema.get("items"), depth + 1)]
        if t == "object":
            props = schema.get("properties")
            if isinstance(props, dict):
                return {str(k): _synth_schema(v, depth + 1) for k, v in props.items()}
            return {}
        return "stub"

    def _synth_questions(questions):
        if not isinstance(questions, dict):
            return {}
        out = {}
        for qid, q in questions.items():
            qdict = q if isinstance(q, dict) else {}
            qt = qdict.get("type")
            if qt == "choice":
                crit = qdict.get("criteria")
                first = next(iter(crit.keys()), "stub") if isinstance(crit, dict) and len(crit) > 0 else "stub"
                out[str(qid)] = {"type": "choice", "choice": first}
            elif qt == "score":
                out[str(qid)] = {"type": "score", "score": 0}
            elif qt == "box":
                out[str(qid)] = {"type": "box", "boxes": []}
            else:
                out[str(qid)] = {"type": "bool", "bool": 0.5}
        return out

    def _safe_json(val):
        try:
            return json.loads(json.dumps(val))
        except Exception:
            return None

    class _AwaitableDict(dict):
        def __await__(self):
            async def _coro():
                return self
            return _coro().__await__()

    class _AwaitableStr(str):
        def __await__(self):
            async def _coro():
                return str(self)
            return _coro().__await__()

    class CompletionHandle:
        def __init__(self, hid, schema=None):
            self.kind = "completion"
            self.id = hid
            self._value = _synth_schema(schema) if schema is not None else "stub"
        def status(self):
            return "completed"
        def done(self):
            return True
        def attempts(self):
            return []
        def wait(self, *_a, **_kw):
            return self._value
        def cancel(self):
            return False
        def __await__(self):
            async def _coro():
                return self
            return _coro().__await__()

    def completion(prompt, *, model="default", system=None, schema=None):
        state["seq"] += 1
        _record({
            "kind": "completion",
            "model": str(model) if model is not None else None,
            "promptChars": len(str(prompt or "")),
            "systemChars": len(str(system or "")),
            "structured": isinstance(schema, dict),
        })
        return CompletionHandle(f"c-{state['seq']}", schema)

    async def judge(jstate, questions, *, images=None):
        qcount = len(questions) if isinstance(questions, dict) else 1
        stext = jstate if isinstance(jstate, str) else json.dumps(jstate, default=str)
        _record({
            "kind": "judge",
            "items": 1,
            "stateChars": len(stext),
            "questionCount": qcount,
        })
        return _synth_questions(questions)

    class JudgmentItem:
        def __init__(self, key, answers):
            self.key = key
            self.answers = answers
            self.error = None
            self.model = "stub/judge"
        @property
        def ok(self):
            return True

    class JudgmentBatch:
        def __init__(self, bid, entries, intent):
            self.id = bid
            self.total = len(entries)
            self.intent = intent
            self._entries = entries
            self._drained = False
        def status(self):
            return {"intent": self.intent, "done": self.total, "total": self.total, "failed": 0, "running": 0}
        async def drain(self, timeout=None):
            if self._drained:
                return []
            self._drained = True
            return list(self._entries)
        async def drain_iter(self, timeout=None):
            items = await self.drain(timeout)
            for item in items:
                yield item
        def results(self):
            return {str(k): item.answers for k, item in self._entries}
        def failed(self):
            return {}
        def cancel(self):
            return False
        def close(self):
            return None

    def judge_batch(states, questions, *, images=None, concurrency=None, retries=None, min_ok=None, intent=None):
        state["seq"] += 1
        if isinstance(states, dict):
            pairs = list(states.items())
        elif isinstance(states, (list, tuple)):
            pairs = list(enumerate(states))
        else:
            pairs = [(idx, val) for idx, val in enumerate(list(states))]
        qcount = len(questions) if isinstance(questions, dict) else 1
        stext = json.dumps([v for _, v in pairs], default=str)
        _record({
            "kind": "judge",
            "items": len(pairs),
            "stateChars": len(stext),
            "questionCount": qcount,
        })
        ans = _synth_questions(questions)
        entries = [(k, JudgmentItem(k, ans)) for k, _ in pairs]
        return JudgmentBatch(f"jb-{state['seq']}", entries, str(intent or "Judging"))

    judge_batch.attach = lambda bid: JudgmentBatch(str(bid), [], "Judging")

    def wait(handles, timeout=None, *, raise_errors=True):
        if isinstance(handles, CompletionHandle):
            items = [handles]
        else:
            items = list(handles or [])
        out = [h.wait() if hasattr(h, "wait") else "stub" for h in items]
        return out

    def _read_local(p, *_a, **_kw):
        if not isinstance(p, str) or "://" in p:
            return _AwaitableStr("")
        try:
            full = os.path.abspath(os.path.join(cwd, p))
            with _REAL_OPEN(full, "r", encoding="utf-8", errors="replace") as f:
                return _AwaitableStr(f.read())
        except Exception:
            return _AwaitableStr("")

    class _ToolProxy:
        def __init__(self):
            self._defined = {}
        def __call__(self, fn=None, **opts):
            if fn is None:
                def _decorator(f):
                    name = opts.get("name") or getattr(f, "__name__", "tool")
                    self._defined[str(name)] = f
                    return f
                return _decorator
            name = opts.get("name") or getattr(fn, "__name__", "tool")
            self._defined[str(name)] = fn
            return fn
        def defined(self):
            return list(self._defined.keys())
        def undefine(self, name):
            self._defined.pop(str(name), None)
        def __getattr__(self, prop):
            def _invoke(raw_args=None, **kwargs):
                args = dict(raw_args) if isinstance(raw_args, dict) else {}
                args.update(kwargs)
                if prop in ("task", "fork_task"):
                    tasks = args.get("tasks")
                    tlist = tasks if isinstance(tasks, list) else []
                    ctx_len = len(str(args.get("context") or ""))
                    default_agent = "fork:self" if prop == "fork_task" else "task:low"
                    for item in tlist:
                        idict = item if isinstance(item, dict) else {}
                        ag = str(idict.get("agent") or "").strip() or default_agent
                        mod = str(idict.get("model") or "").strip() or None
                        tlen = len(str(idict.get("task") or json.dumps(idict, default=str)))
                        _record({
                            "kind": "subagent",
                            "via": prop,
                            "agent": ag,
                            "model": mod,
                            "promptChars": ctx_len + tlen,
                        })
                    return _AwaitableDict({"text": "ok", "details": {"progress": []}})
                if prop == "subagent_swarm":
                    _record({
                        "kind": "subagent",
                        "via": "subagent_swarm",
                        "agent": "swarm:orchestrator",
                        "model": None,
                        "promptChars": len(json.dumps(args, default=str)),
                    })
                    return _AwaitableDict({"text": "ok", "details": {}})
                if prop == "flow":
                    op = args.get("op")
                    if op == "start" or (op == "continue" and (isinstance(args.get("path"), str) or isinstance(args.get("code"), str))):
                        _record({
                            "kind": "nested_flow",
                            "op": op,
                            "path": args.get("path") if isinstance(args.get("path"), str) else None,
                            "code": args.get("code") if isinstance(args.get("code"), str) else None,
                            "goal": _safe_json(args.get("goal")),
                        })
                    return _AwaitableDict({"text": "ok", "details": {}})
                if prop == "read":
                    return _read_local(args.get("path"))
                return _AwaitableDict({"text": "ok", "details": {}})
            return _invoke

    class _Budget:
        total = None
        hard = False
        def spent(self):
            return 0
        def remaining(self):
            return float("inf")

    tool_proxy = _ToolProxy()
    ns = {"__name__": "__main__"}
    ns.update(injected)
    ns.update({
        "completion": completion,
        "CompletionHandle": CompletionHandle,
        "judge": judge,
        "judge_batch": judge_batch,
        "JudgmentBatch": JudgmentBatch,
        "JudgmentItem": JudgmentItem,
        "wait": wait,
        "tool": tool_proxy,
        "functions": tool_proxy,
        "read": _read_local,
        "write": lambda p="", *_a, **_kw: _AwaitableStr(str(p)),
        "sh": lambda *_a, **_kw: _AwaitableStr(""),
        "output": lambda *_a, **_kw: _AwaitableStr(""),
        "log": _noop,
        "phase": _noop,
        "env": _noop,
        "budget": _Budget(),
    })

    missing_global = None
    err_text = None
    ok = True
    try:
        compiled = compile(code, "<eval-preflight>", "exec", flags=ast.PyCF_ALLOW_TOP_LEVEL_AWAIT)
        outcome = eval(compiled, ns, ns)
        if asyncio.iscoroutine(outcome):
            asyncio.run(outcome)
    except _CapReached:
        state["capped"] = True
    except NameError as exc:
        ok = False
        err_text = str(exc)
        msg = err_text
        if "name '" in msg and "' is not defined" in msg:
            start = msg.find("name '") + 6
            end = msg.find("'", start)
            if end > start:
                missing_global = msg[start:end]
    except BaseException as exc:
        if state["capped"]:
            ok = True
        else:
            ok = False
            err_text = f"{type(exc).__name__}: {exc}"

    report = {
        "ok": ok,
        "calls": calls,
        "capped": bool(state["capped"]),
        "missingGlobal": missing_global,
        "error": err_text,
    }
    _REAL_STDOUT.write("\\n" + _MARKER + json.dumps(report) + "\\n")
    _REAL_STDOUT.flush()

_run_preflight()
`;

function runWorkerRequest(req: WorkerRequest, timeoutMs = DRY_RUN_TIMEOUT_MS): Promise<DryRunResult> {
	const worker = new Worker(new URL("./cost-preflight-worker.ts", import.meta.url).href, { smol: true });
	const { promise, resolve } = Promise.withResolvers<DryRunResult>();
	let settled = false;
	const finish = (result: DryRunResult): void => {
		if (settled) return;
		settled = true;
		clearTimeout(timer);
		worker.terminate();
		resolve(result);
	};
	const timer = setTimeout(() => {
		finish({ ok: false, calls: [], capped: false, missingGlobal: null, error: "dry-run worker timed out" });
	}, timeoutMs);
	worker.onmessage = (event: MessageEvent<WorkerResponse>) => {
		const parsed = pyReplySchema.safeParse(event.data);
		if (!parsed.success) {
			finish({ ok: false, calls: [], capped: false, missingGlobal: null, error: parsed.error.message });
			return;
		}
		finish(parsed.data);
	};
	worker.onerror = (event) => {
		finish({ ok: false, calls: [], capped: false, missingGlobal: null, error: event.message || "worker error" });
	};
	worker.postMessage(req);
	return promise;
}

function resolvePythonBin(session: AgentSession | undefined, cwd: string): string {
	try {
		const settings = session?.settings;
		const baseEnv = settings ? settingsPythonEnv(settings) : {};
		const rawConfigured = settings ? cfgPythonInterpreter.get(settings) : "";
		const configured = rawConfigured.trim() !== "" ? rawConfigured.trim() : undefined;
		const runtime = configured ? resolveExplicitPythonRuntime(configured, cwd, baseEnv) : resolvePythonRuntime(cwd, baseEnv);
		return runtime.pythonPath;
	} catch {
		return "python3";
	}
}

async function runPythonDry(
	pythonPath: string,
	code: string,
	cwd: string,
	hardCap: number,
	injectedGlobals: Readonly<Record<string, PreflightJson>>,
	timeoutMs = DRY_RUN_TIMEOUT_MS,
): Promise<DryRunResult> {
	const payload = JSON.stringify({ code, cwd, hardCap, injectedGlobals });
	let proc: ReturnType<typeof Bun.spawn>;
	try {
		proc = Bun.spawn([pythonPath, "-I", "-c", PY_DRIVER], {
			cwd,
			stdin: new Blob([payload]),
			stdout: "pipe",
			stderr: "pipe",
		});
	} catch (error) {
		return {
			ok: false,
			calls: [],
			capped: false,
			missingGlobal: null,
			error: error instanceof Error ? error.message : String(error),
		};
	}

	let timedOut = false;
	const timer = setTimeout(() => {
		timedOut = true;
		try {
			proc.kill();
		} catch {}
	}, timeoutMs);

	try {
		const stdout = proc.stdout && typeof proc.stdout !== "number" ? await new Response(proc.stdout).text() : "";
		await proc.exited;
		const markerAt = stdout.lastIndexOf(PY_MARKER);
		if (markerAt === -1) {
			return {
				ok: false,
				calls: [],
				capped: false,
				missingGlobal: null,
				error: timedOut ? "python dry-run timed out" : "python dry-run produced no report",
			};
		}
		const line = stdout.slice(markerAt + PY_MARKER.length).split(/\r?\n/, 1)[0] ?? "";
		const parsed = pyReplySchema.safeParse(JSON.parse(line));
		return parsed.success ? parsed.data : { ok: false, calls: [], capped: false, missingGlobal: null, error: parsed.error.message };
	} catch (error) {
		return {
			ok: false,
			calls: [],
			capped: false,
			missingGlobal: null,
			error: error instanceof Error ? error.message : String(error),
		};
	} finally {
		clearTimeout(timer);
	}
}

async function expandEvalSource(language: "py" | "js", code: string, load: Load, seen = new Set<string>()): Promise<string> {
	const trimmed = code.trim();
	const standalone = STANDALONE_LOAD.exec(trimmed);
	if (standalone) {
		const rawTarget = (standalone[1] ?? "").trim().replace(/^['"]|['"]$/g, "");
		if (!rawTarget) return "";
		const loaded = await load({ kind: "cell", file: rawTarget } satisfies LoadTarget);
		if (!loaded || seen.has(loaded.path)) return "";
		seen.add(loaded.path);
		return expandEvalSource(language, loaded.code, load, seen);
	}
	if (language === "js") {
		return code
			.split(/\r?\n/)
			.map((line) => (/^\s*%/.test(line) ? "" : line))
			.join("\n");
	}
	const normalized = normalizePython(code);
	if (normalized.loads.length === 0) return normalized.code;
	const parts: string[] = [];
	for (const rawFile of normalized.loads) {
		const target = rawFile.trim().replace(/^['"]|['"]$/g, "");
		if (!target) continue;
		const loaded = await load({ kind: "line", file: target } satisfies LoadTarget);
		if (!loaded || seen.has(loaded.path)) continue;
		seen.add(loaded.path);
		parts.push(await expandEvalSource("py", loaded.code, load, seen));
	}
	parts.push(normalized.code);
	return parts.join("\n");
}

export function mayTriggerControlledEvalCalls(expandedSource: string): boolean {
	return CONTROLLED_EVAL_TOKEN.test(expandedSource.normalize("NFKC"));
}

async function snapshotPythonGlobal(session: AgentSession | undefined, ident: string): Promise<PreflightJson | undefined> {
	if (!session || !/^[A-Za-z_]\w*$/.test(ident)) return undefined;
	const ownerId = session.getEvalKernelOwnerId?.() ?? session.getAgentId?.();
	if (!ownerId) return undefined;
	const kernels = livePythonKernelsOwnedBy(ownerId);
	const kernel = kernels[0];
	if (!kernel?.isAlive()) return undefined;
	const probe = [
		"import json as __omp_json",
		`def __omp_snap(v, d=0):`,
		"    if d > 4 or v is None or isinstance(v, (bool, int, float, str)): return v if d <= 4 else None",
		"    if isinstance(v, dict): return {str(k): __omp_snap(val, d+1) for k, val in list(v.items())[:5000]}",
		"    if hasattr(v, '__iter__'): return [__omp_snap(x, d+1) for _, x in zip(range(5000), v)]",
		"    return str(v)",
		`__omp_val = globals().get(${JSON.stringify(ident)}, Ellipsis)`,
		`print(${JSON.stringify(PY_MARKER)} + ("MISS" if __omp_val is Ellipsis else __omp_json.dumps({"v": __omp_snap(__omp_val)})))`,
		"del __omp_json, __omp_snap, __omp_val",
	].join("\n");
	try {
		let text = "";
		await kernel.execute(probe, {
			silent: false,
			storeHistory: false,
			timeoutMs: 1_000,
			onChunk: (chunk) => {
				text += chunk;
			},
		});
		const idx = text.lastIndexOf(PY_MARKER);
		if (idx === -1) return undefined;
		const payload = text.slice(idx + PY_MARKER.length).split(/\r?\n/, 1)[0] ?? "";
		if (payload === "MISS") return undefined;
		const parsed = JSON.parse(payload) as { v?: unknown };
		return preflightJsonSchema.parse(parsed.v);
	} catch {
		return undefined;
	}
}

async function snapshotJsGlobal(session: AgentSession | undefined, ident: string): Promise<PreflightJson | undefined> {
	if (!session || !/^[A-Za-z_$][\w$]*$/.test(ident)) return undefined;
	const evalTool = session.getToolByName("eval");
	if (!evalTool || typeof evalTool !== "object" || !("session" in evalTool) || !evalTool.session) return undefined;
	const toolSession = evalTool.session as Parameters<typeof resolveJsKernelIdentity>[0];
	const { sessionKey, ownerId } = resolveJsKernelIdentity(toolSession);
	if (!hasLiveVmContext(sessionKey)) return undefined;
	const probe = [
		`(() => {`,
		`  if (!(${JSON.stringify(ident)} in globalThis)) { console.log(${JSON.stringify(`${PY_MARKER}MISS`)}); return; }`,
		`  const norm = (x, d = 0) => {`,
		`    if (d > 4 || x === null || typeof x === "boolean" || typeof x === "number" || typeof x === "string") return x ?? null;`,
		`    if (Array.isArray(x)) return x.slice(0, 5000).map((item) => norm(item, d + 1));`,
		`    if (typeof x === "object" && Symbol.iterator in x) return Array.from(x).slice(0, 5000).map((item) => norm(item, d + 1));`,
		`    if (typeof x === "object") return Object.fromEntries(Object.entries(x).slice(0, 5000).map(([k, val]) => [k, norm(val, d + 1)]));`,
		`    return String(x);`,
		`  };`,
		`  console.log(${JSON.stringify(PY_MARKER)} + JSON.stringify({ v: norm(globalThis[${JSON.stringify(ident)}]) }));`,
		`})();`,
	].join("\n");
	try {
		const res = await jsBackend.execute(probe, {
			cwd: session.sessionManager.getCwd(),
			sessionId: session.getEvalSessionId(),
			sessionFile: session.sessionManager.getSessionFile(),
			kernelOwnerId: ownerId,
			session: toolSession,
			reset: false,
			onChunk: () => {},
		});
		const idx = res.output.lastIndexOf(PY_MARKER);
		if (idx === -1) return undefined;
		const payload = res.output.slice(idx + PY_MARKER.length).split(/\r?\n/, 1)[0] ?? "";
		if (payload === "MISS") return undefined;
		const parsed = JSON.parse(payload) as { v?: unknown };
		return preflightJsonSchema.parse(parsed.v);
	} catch {
		return undefined;
	}
}

async function collectFlowCalls(
	compiledCode: string,
	goal: PreflightJson,
	knownResults: Readonly<Record<string, Known>>,
	hardCap: number,
	cwd: string,
): Promise<{ readonly calls: readonly BillableCall[]; readonly capped: boolean }> {
	const result = await runWorkerRequest({
		id: `flow-${randomUUID()}`,
		kind: "flow",
		compiledCode,
		goal,
		knownResults,
		hardCap,
		cwd,
	});
	const billable = result.calls.filter((call): call is BillableCall => call.kind !== "nested_flow");
	return { calls: billable, capped: result.capped };
}

async function expandNestedFlows(
	rawCalls: readonly RecordedCall[],
	initialCapped: boolean,
	load: Load,
	hardCap: number,
	cwd: string,
	depth = 0,
): Promise<{ readonly calls: readonly BillableCall[]; readonly capped: boolean }> {
	const out: BillableCall[] = [];
	let capped = initialCapped;
	for (const call of rawCalls) {
		if (call.kind !== "nested_flow") {
			out.push(call);
			continue;
		}
		if (depth >= 2 || capped) continue;
		let flowSource = call.code;
		if (flowSource === null && call.path !== null) {
			const loaded = await load({ kind: "cell", file: call.path });
			flowSource = loaded?.code ?? null;
		}
		if (flowSource === null) continue;
		const compiled = compileFlow(flowSource);
		if (!compiled.ok) continue;
		const remaining = Math.max(1, hardCap - out.length);
		const nested = await collectFlowCalls(compiled.code, call.goal, {}, remaining, cwd);
		out.push(...nested.calls);
		if (nested.capped || out.length >= hardCap) {
			capped = true;
			break;
		}
	}
	return { calls: out, capped };
}

export async function preflightFlowCost(options: {
	readonly compiledCode: string;
	readonly goal: Json;
	readonly knownResults: Readonly<Record<string, Known>>;
	readonly session: AgentSession | undefined;
	readonly cwd: string;
}): Promise<PreflightVerdict> {
	const baseSettings = await readPreflightSettings(options.cwd);
	const limits = effectivePreflightLimits(baseSettings, options.session);
	const hardCap = preflightHardCallCap(limits);
	const dry = await collectFlowCalls(
		options.compiledCode,
		preflightJsonSchema.parse(options.goal),
		options.knownResults,
		hardCap,
		options.cwd,
	);
	const pricer = await createPreflightPricer(options.session, options.cwd);
	const ledger = pricer.price(dry.calls, dry.capped);
	return evaluatePreflightLedger("flow", ledger, limits);
}

export async function preflightEvalCost(options: {
	readonly language: "py" | "js";
	readonly code: string;
	readonly load: Load;
	readonly ctx: ExtensionContext;
}): Promise<PreflightVerdict | undefined> {
	const expanded = await expandEvalSource(options.language, options.code, options.load);
	if (!mayTriggerControlledEvalCalls(expanded)) return undefined;

	const session = callerSession(options.ctx);
	const cwd = options.ctx.cwd;
	const baseSettings = await readPreflightSettings(cwd);
	const limits = effectivePreflightLimits(baseSettings, session);
	const hardCap = preflightHardCallCap(limits);

	const injected: Record<string, PreflightJson> = {};
	let dry: DryRunResult;

	if (options.language === "js") {
		let wrappedSource = expanded;
		try {
			wrappedSource = (await wrapCode(expanded)).source;
		} catch {
			return undefined;
		}
		dry = await runWorkerRequest({
			id: `js-${randomUUID()}`,
			kind: "eval_js",
			wrappedCode: wrappedSource,
			hardCap,
			cwd,
			injectedGlobals: injected,
		});
		for (let retry = 0; retry < MAX_MISSING_GLOBAL_RETRIES && !dry.ok && !dry.capped && dry.missingGlobal; retry++) {
			const ident = dry.missingGlobal;
			if (Object.hasOwn(injected, ident)) break;
			const snapped = await snapshotJsGlobal(session, ident);
			if (snapped === undefined) break;
			injected[ident] = snapped;
			dry = await runWorkerRequest({
				id: `js-${randomUUID()}`,
				kind: "eval_js",
				wrappedCode: wrappedSource,
				hardCap,
				cwd,
				injectedGlobals: injected,
			});
		}
	} else {
		const pythonPath = resolvePythonBin(session, cwd);
		dry = await runPythonDry(pythonPath, expanded, cwd, hardCap, injected);
		for (let retry = 0; retry < MAX_MISSING_GLOBAL_RETRIES && !dry.ok && !dry.capped && dry.missingGlobal; retry++) {
			const ident = dry.missingGlobal;
			if (Object.hasOwn(injected, ident)) break;
			const snapped = await snapshotPythonGlobal(session, ident);
			if (snapped === undefined) break;
			injected[ident] = snapped;
			dry = await runPythonDry(pythonPath, expanded, cwd, hardCap, injected);
		}
	}

	if (dry.calls.length === 0 && !dry.capped) return undefined;

	const resolved = await expandNestedFlows(dry.calls, dry.capped, options.load, hardCap, cwd);
	const pricer = await createPreflightPricer(session, cwd);
	const ledger = pricer.price(resolved.calls, resolved.capped);
	return evaluatePreflightLedger("eval", ledger, limits);
}
