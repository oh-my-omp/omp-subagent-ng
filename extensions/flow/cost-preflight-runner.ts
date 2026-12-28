import { z } from "@oh-my-pi/omptype/zod";
import type { AgentSession, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { hasLiveVmContext, wrapCode } from "@oh-my-pi/pi-coding-agent/eval/js/context-manager";
import jsBackend, { resolveJsKernelIdentity } from "@oh-my-pi/pi-coding-agent/eval/js/index";
import { livePythonKernelsOwnedBy } from "@oh-my-pi/pi-coding-agent/eval/py/executor";
import { resolveExplicitPythonRuntime, resolvePythonRuntime, settingsPythonEnv } from "@oh-my-pi/pi-coding-agent/eval/py/runtime";
import { callerSession } from "../_shared/caller-session.ts";
import {
	type BillableCall,
	type ComplexityJudge,
	effectivePreflightLimit,
	groupCalls,
	judgePreflight,
	type PreflightJson,
	type PreflightVerdict,
	preflightCallCap,
	preflightJsonSchema,
	type RecordedCall,
	readPreflightBudget,
	recordedCallSchema,
} from "../_shared/cost-preflight.ts";
import { errorText } from "../_shared/errors.ts";
import { normalizePython } from "../_shared/eval-python.ts";
import { sessionArtifactsDir } from "../_shared/session-files.ts";
import { type KeyPaths, sliceJsCell, WHOLE } from "./cost-preflight-slice-js.ts";
import { PY_SLICER } from "./cost-preflight-slice-py.ts";
import type { WorkerRequest } from "./cost-preflight-worker.ts";
import type { Load, LoadTarget } from "./eval-guard.ts";
import { latestRun, peekRun, reduce, resultsOf } from "./journal.ts";
import type { Json, Known } from "./kernel.ts";
import { compileFlow } from "./types.ts";

const DRY_RUN_TIMEOUT_MS = 2_500;
const PYTHON_REPORT_GRACE_MS = 1_000;
const NESTED_FLOWS_TIMEOUT_MS = 5_000;
const SNAPSHOT_COST_LIMIT = 1_000_000;
const SNAPSHOT_CHARS_PER_COST = 50;
const SNAPSHOT_SHORT_CONTAINER = 100;
const SNAPSHOT_TIMEOUT_MS = 3_000;
const MAX_MISSING_GLOBAL_RETRIES = 3;
const PY_MARKER = "__OMP_PREFLIGHT_JSON__";

const CONTROLLED_EVAL_TOKEN =
	/\b(?:completion|task|fork_task|subagent_swarm|flow|getattr|globals|eval|exec|Reflect)\b|(?:tool|functions|globalThis)\s*\[/;

const CONTROLLED_CALL =
	/\bcompletion\b|\b(?:task|fork_task|subagent_swarm|flow)\s*\(|\b(?:tool|functions)\s*(?:\[|\.\s*(?:task|fork_task|subagent_swarm|flow)\b)|=\s*(?:tool|functions)\b(?!\s*\.)|\bgetattr\s*\(\s*tool\b/;

const STANDALONE_LOAD = /^%load(?:[ \t]+([^\r\n]*))?$/;

const outcomeShape = {
	ok: z.boolean(),
	capped: z.boolean(),
	gaps: z.array(z.string()),
	missingGlobal: z.string().nullable(),
	error: z.string().nullable(),
};

const pyReplySchema = z.object({ ...outcomeShape, calls: z.array(recordedCallSchema), missingPaths: z.array(z.array(z.string())) });

const workerMessageSchema = z.union([
	z.object({ kind: z.literal("call"), call: recordedCallSchema }),
	z.object({ kind: z.literal("end"), ...outcomeShape }),
]);

type DryRunResult = z.infer<typeof pyReplySchema>;

const failedRun = (error: string, calls: RecordedCall[] = []): DryRunResult => ({
	ok: false,
	calls,
	capped: false,
	gaps: [],
	missingGlobal: null,
	missingPaths: WHOLE,
	error,
});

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
import threading
import time
import unittest.mock
import urllib.request

${PY_SLICER}

_REAL_STDOUT = sys.__stdout__
_REAL_OPEN = builtins.open
_REAL_OS_OPEN = os.open
_MARKER = ${JSON.stringify(PY_MARKER)}

def _run_preflight():
    payload = json.loads(sys.stdin.read())
    code = payload["code"]
    cwd = payload["cwd"]
    hard_cap = int(payload["hardCap"])
    injected = payload.get("injectedGlobals") or {}
    loop = asyncio.new_event_loop()
    gaps = set()

    try:
        os.chdir(cwd)
    except Exception:
        pass
    sys.dont_write_bytecode = True
    if cwd not in sys.path:
        sys.path.insert(0, cwd)

    sys.stdout = io.StringIO()
    sys.stderr = io.StringIO()

    def _safe_open(file, mode="r", *args, **kwargs):
        m = str(mode)
        if any(flag in m for flag in ("w", "a", "x", "+")):
            return io.BytesIO() if "b" in m else io.StringIO()
        return _REAL_OPEN(file, mode, *args, **kwargs)

    write_mask = os.O_WRONLY | os.O_RDWR | os.O_CREAT | os.O_TRUNC | os.O_APPEND

    def _safe_os_open(path, flags, mode=0o777, *args, **kwargs):
        if flags & write_mask:
            return _REAL_OS_OPEN(os.devnull, os.O_RDWR)
        return _REAL_OS_OPEN(path, flags, mode, *args, **kwargs)

    denied_events = frozenset((
        "ctypes.dlopen", "ctypes.dlsym", "os.chflags", "os.chmod", "os.chown", "os.exec", "os.fork", "os.forkpty", "os.kill", "os.killpg", "os.link",
        "os.lockf", "os.mkdir", "os.posix_spawn", "os.remove", "os.removexattr", "os.rename", "os.rmdir", "os.setxattr",
        "os.spawn", "os.startfile", "os.symlink", "os.system", "os.truncate", "os.utime", "pty.spawn",
        "socket.bind", "socket.connect", "socket.getaddrinfo", "socket.gethostbyaddr", "socket.gethostbyname",
        "socket.sendmsg", "socket.sendto", "subprocess.Popen", "webbrowser.open",
        "winreg.CreateKey", "winreg.DeleteKey", "winreg.DeleteValue", "winreg.SetValue", "_winapi.CreateProcess",
    ))
    denied_modules = frozenset(("_dbm", "_gdbm", "_multiprocessing", "_posixshmem", "_sqlite3"))
    stdlib = getattr(sys, "stdlib_module_names", None)
    denied_imports = []

    def _native_outside_stdlib(name, filename):
        top = name.partition(".")[0]
        if filename is None or top in ("numpy", "pandas"):
            return False
        return "lib-dynload" not in filename if stdlib is None else top not in stdlib

    def _audit(event, args):
        if event == "open":
            flags = args[2]
            denied = isinstance(flags, int) and flags & write_mask and args[0] != os.devnull
        elif event == "import":
            if args[0] in denied_modules or _native_outside_stdlib(args[0], args[1]):
                gaps.add(f"import {args[0]}")
                denied_imports.append(args[0])
                raise ImportError(f"the cost preflight dry run does not load {args[0]}")
            denied = False
        else:
            denied = event in denied_events and not (event == "ctypes.dlopen" and args[0] is None)
        if denied:
            gaps.add(event)
            raise PermissionError(f"the cost preflight dry run does not allow {event}")

    builtins.open = _safe_open
    io.open = _safe_open
    os.open = _safe_os_open

    def _noop(*_a, **_kw):
        return None

    def _skipped(name, result):
        def _call(*_a, **_kw):
            gaps.add(name)
            return result()
        return _call

    for _name in ("remove", "unlink", "rmdir", "removedirs", "mkdir", "makedirs", "mkfifo", "mknod", "rename", "renames", "replace", "chmod", "chown", "symlink", "link", "truncate", "utime", "kill", "killpg"):
        if hasattr(os, _name):
            setattr(os, _name, _noop)
    os.system = _skipped("os.system", lambda: 0)
    os.popen = _skipped("os.popen", io.StringIO)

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
            gaps.add("subprocess")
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

    subprocess.run = _skipped("subprocess", _FakeCompletedProcess)
    subprocess.Popen = _FakePopen
    subprocess.call = _skipped("subprocess", lambda: 0)
    subprocess.check_call = _skipped("subprocess", lambda: 0)
    subprocess.check_output = _skipped("subprocess", str)
    subprocess.getoutput = _skipped("subprocess", str)
    subprocess.getstatusoutput = _skipped("subprocess", lambda: (0, ""))
    if "_posixsubprocess" in sys.modules:
        def _no_fork_exec(*_a, **_kw):
            gaps.add("subprocess")
            raise PermissionError("the cost preflight dry run does not start processes")
        sys.modules["_posixsubprocess"].fork_exec = _no_fork_exec
    urllib.request.urlopen = _skipped("urlopen()", io.BytesIO)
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
        if entry["kind"] != "nested_flow":
            state["billable"] += 1
        if state["billable"] >= hard_cap:
            state["capped"] = True
            raise _CapReached()

    def _site():
        frame = sys._getframe(1)
        while frame is not None and frame.f_code.co_filename != "<eval-preflight>":
            frame = frame.f_back
        return "" if frame is None else str(frame.f_lineno)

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
        text = str(prompt or "")
        system_text = str(system or "")
        _record({
            "kind": "completion",
            "model": str(model) if model is not None else None,
            "inputChars": len(text) + len(system_text),
            "sample": f"{system_text}\\n{text}".strip()[:1200],
            "site": _site(),
        })
        return CompletionHandle(f"c-{state['seq']}", schema)

    async def judge(jstate, questions, *, images=None):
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
            gaps.add("read()")
            return _AwaitableStr("")
        try:
            full = os.path.abspath(os.path.join(cwd, p))
            with _REAL_OPEN(full, "r", encoding="utf-8", errors="replace") as f:
                return _AwaitableStr(f.read())
        except Exception:
            gaps.add("read()")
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
                    called_at = _site()
                    default_agent = "fork:self" if prop == "fork_task" else "task:low"
                    for item in tlist:
                        idict = item if isinstance(item, dict) else {}
                        ag = str(idict.get("agent") or "").strip() or default_agent
                        mod = str(idict.get("model") or "").strip() or None
                        text = str(idict.get("task") or json.dumps(idict, default=str))
                        effort = idict.get("effort")
                        _record({
                            "kind": "subagent",
                            "via": prop,
                            "agent": ag,
                            "model": mod,
                            "effort": effort if effort in ("lo", "med", "hi") else None,
                            "inputChars": ctx_len + len(text),
                            "sample": text[:1200],
                            "site": called_at,
                        })
                    return _AwaitableDict({"text": "ok", "details": {"progress": []}})
                if prop == "subagent_swarm":
                    brief = json.dumps(args, default=str)
                    _record({
                        "kind": "subagent",
                        "via": "subagent_swarm",
                        "agent": "swarm:orchestrator",
                        "model": None,
                        "effort": None,
                        "inputChars": len(brief),
                        "sample": brief[:1200],
                        "site": _site(),
                    })
                    return _AwaitableDict({"text": "ok", "details": {}})
                if prop == "flow":
                    op = args.get("op")
                    if op in ("start", "continue"):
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
                gaps.add(f"tool.{prop}()")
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
    real_import = builtins.__import__
    guarded_import_lines = set()

    def _cell_import(name, globals=None, locals=None, fromlist=(), level=0):
        before = len(denied_imports)
        try:
            return real_import(name, globals, locals, fromlist, level)
        except ImportError:
            if globals is not ns or len(denied_imports) == before or sys._getframe(1).f_lineno in guarded_import_lines:
                raise
            return unittest.mock.MagicMock()

    builtins.__import__ = _cell_import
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
        "sh": _skipped("sh()", _AwaitableStr),
        "output": _skipped("output()", _AwaitableStr),
        "log": _noop,
        "phase": _noop,
        "env": _noop,
        "display": _noop,
        "budget": _Budget(),
    })

    report_lock = threading.Lock()
    missing_paths = [[]]

    def _report(ok, missing_global, err_text):
        report_lock.acquire()
        report = {
            "ok": ok,
            "calls": list(calls),
            "capped": bool(state["capped"]),
            "gaps": sorted(gaps),
            "missingGlobal": missing_global,
            "missingPaths": missing_paths,
            "error": err_text,
        }
        _REAL_STDOUT.write("\\n" + _MARKER + json.dumps(report) + "\\n")
        _REAL_STDOUT.flush()
        os._exit(0)

    watchdog = threading.Timer(float(payload["deadline"]), _report, (False, None, "the dry run timed out"))
    watchdog.daemon = True
    watchdog.start()

    missing_global = None
    err_text = None
    ok = True
    sys.addaudithook(_audit)
    try:
        try:
            tree = _slice_cell(ast.parse(code))
            compiled = compile(tree, "<eval-preflight>", "exec", flags=ast.PyCF_ALLOW_TOP_LEVEL_AWAIT)
        except Exception:
            tree = ast.parse(code)
            compiled = compile(tree, "<eval-preflight>", "exec", flags=ast.PyCF_ALLOW_TOP_LEVEL_AWAIT)
        for node in ast.walk(tree):
            if isinstance(node, ast.Try):
                plain = all(isinstance(child, (ast.Import, ast.ImportFrom, ast.Assign, ast.Return)) for child in node.body)
                if plain and not any(isinstance(part, ast.Call) for child in node.body for part in ast.walk(child)):
                    guarded_import_lines.update(child.lineno for child in node.body)
        outcome = eval(compiled, ns, ns)
        if asyncio.iscoroutine(outcome):
            loop.run_until_complete(outcome)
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
                missing_paths = _read_paths(tree, missing_global) or [[]]
    except BaseException as exc:
        if state["capped"]:
            ok = True
        else:
            ok = False
            err_text = f"{type(exc).__name__}: {exc}"

    _report(ok, missing_global, err_text)

_run_preflight()
`;

function runWorkerRequest(req: WorkerRequest, timeoutMs = DRY_RUN_TIMEOUT_MS): Promise<DryRunResult> {
	const worker = new Worker(new URL("./cost-preflight-worker.ts", import.meta.url).href, { smol: true });
	const { promise, resolve } = Promise.withResolvers<DryRunResult>();
	const calls: RecordedCall[] = [];
	let settled = false;
	const finish = (result: DryRunResult): void => {
		if (settled) return;
		settled = true;
		clearTimeout(timer);
		worker.terminate();
		resolve(result);
	};
	const timer = setTimeout(() => {
		finish(failedRun("the dry run timed out", calls));
	}, timeoutMs);
	worker.onmessage = (event: MessageEvent<unknown>) => {
		const parsed = workerMessageSchema.safeParse(event.data);
		if (!parsed.success) finish(failedRun(parsed.error.message, calls));
		else if (parsed.data.kind === "call") calls.push(parsed.data.call);
		else finish({ ...parsed.data, calls, missingPaths: WHOLE });
	};
	worker.onerror = (event) => {
		finish(failedRun(event.message || "the dry-run worker failed", calls));
	};
	worker.postMessage(req);
	return promise;
}

const pythonSettingsSchema = z.object({ python: z.object({ interpreter: z.string().trim().min(1) }) });

function resolvePythonBin(session: AgentSession | undefined, cwd: string): string {
	try {
		const settings = session?.settings;
		const baseEnv = settings ? settingsPythonEnv(settings) : {};
		const configured = [settings?.getProjectSettings(), settings?.getGlobalSettings()]
			.map((layer) => pythonSettingsSchema.safeParse(layer))
			.find((parsed) => parsed.success)?.data?.python.interpreter;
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
	const payload = JSON.stringify({ code, cwd, hardCap, injectedGlobals, deadline: timeoutMs / 1_000 });
	let proc: ReturnType<typeof Bun.spawn>;
	try {
		proc = Bun.spawn([pythonPath, "-I", "-c", PY_DRIVER], {
			cwd,
			stdin: new Blob([payload]),
			stdout: "pipe",
			stderr: "pipe",
		});
	} catch (error) {
		return failedRun(errorText(error));
	}

	let timedOut = false;
	const timer = setTimeout(() => {
		timedOut = true;
		try {
			proc.kill();
		} catch {}
	}, timeoutMs + PYTHON_REPORT_GRACE_MS);

	try {
		const stdout = proc.stdout && typeof proc.stdout !== "number" ? await new Response(proc.stdout).text() : "";
		await proc.exited;
		const markerAt = stdout.lastIndexOf(PY_MARKER);
		if (markerAt === -1) return failedRun(timedOut ? "the dry run timed out" : "the dry run ended without a report");
		const line = stdout.slice(markerAt + PY_MARKER.length).split(/\r?\n/, 1)[0] ?? "";
		const parsed = pyReplySchema.safeParse(JSON.parse(line));
		return parsed.success ? parsed.data : failedRun(parsed.error.message);
	} catch (error) {
		return failedRun(errorText(error));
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

const snapshotSchema = z.object({ value: preflightJsonSchema, cut: z.boolean() });

type Snapshot = z.infer<typeof snapshotSchema>;

function parseSnapshot(output: string): Snapshot | undefined {
	const at = output.lastIndexOf(PY_MARKER);
	if (at === -1) return undefined;
	const payload = output.slice(at + PY_MARKER.length).split(/\r?\n/, 1)[0] ?? "";
	return payload === "MISS" ? undefined : snapshotSchema.parse(JSON.parse(payload));
}

async function snapshotPythonGlobal(session: AgentSession | undefined, ident: string, paths: KeyPaths): Promise<Snapshot | undefined> {
	if (!session || !/^[A-Za-z_]\w*$/.test(ident)) return undefined;
	const ownerId = session.getEvalKernelOwnerId?.() ?? session.getAgentId?.();
	if (!ownerId) return undefined;
	const kernels = livePythonKernelsOwnedBy(ownerId);
	const kernel = kernels[0];
	if (!kernel?.isAlive()) return undefined;
	const probe = [
		"def __omp_probe(name, paths):",
		"    import collections, json",
		"    dicts = (dict, collections.defaultdict, collections.OrderedDict, collections.Counter)",
		"    rows = (list, tuple, set, frozenset, range, collections.deque)",
		`    left = ${SNAPSHOT_COST_LIMIT}`,
		"    cut = False",
		"    class Full(Exception): pass",
		"    def spend(v):",
		"        nonlocal left",
		`        left -= 1 + (len(v) // ${SNAPSHOT_CHARS_PER_COST} if type(v) is str else 0)`,
		"        if left < 0: raise Full",
		"    def snap(v, d, whole):",
		"        nonlocal cut",
		"        spend(v)",
		"        if v is None or type(v) in (bool, int, float, str): return v",
		"        keyed = type(v) in dicts",
		"        if d >= 8 or not (keyed or type(v) in rows): raise TypeError(type(v).__name__)",
		`        inner = whole or len(v) >= ${SNAPSHOT_SHORT_CONTAINER}`,
		"        out = []",
		"        try:",
		"            for item in v.items() if keyed else v:",
		"                if keyed: spend(str(item[0]))",
		"                out.append((str(item[0]), snap(item[1], d + 1, inner)) if keyed else snap(item, d + 1, inner))",
		"        except Full:",
		"            if whole or not out: raise",
		"            cut = True",
		"        return dict(out) if keyed else out",
		"    def pick(v, paths):",
		"        nonlocal left",
		"        if [] in paths or type(v) not in dicts:",
		`            left = ${SNAPSHOT_COST_LIMIT}`,
		"            return snap(v, 0, False)",
		"        return {key: pick(v[key], [p[1:] for p in paths if p[0] == key]) for key in {p[0] for p in paths} if key in v}",
		"    try:",
		"        value = pick(globals()[name], paths)",
		'        return json.dumps({"value": value, "cut": cut}, ensure_ascii=False)',
		"    except Exception:",
		'        return "MISS"',
		"try:",
		`    print(${JSON.stringify(PY_MARKER)} + __omp_probe(${JSON.stringify(ident)}, ${JSON.stringify(paths)}))`,
		"finally:",
		"    del __omp_probe",
	].join("\n");
	try {
		let text = "";
		await kernel.execute(probe, {
			silent: false,
			storeHistory: false,
			timeoutMs: SNAPSHOT_TIMEOUT_MS,
			onChunk: (chunk) => {
				text += chunk;
			},
		});
		return parseSnapshot(text);
	} catch {
		return undefined;
	}
}

async function snapshotJsGlobal(session: AgentSession | undefined, ident: string, paths: KeyPaths): Promise<Snapshot | undefined> {
	if (!session || !/^[A-Za-z_$][\w$]*$/.test(ident)) return undefined;
	const evalTool = session.getToolByName("eval");
	if (!evalTool || typeof evalTool !== "object" || !("session" in evalTool) || !evalTool.session) return undefined;
	const toolSession = evalTool.session as Parameters<typeof resolveJsKernelIdentity>[0];
	const { sessionKey, ownerId } = resolveJsKernelIdentity(toolSession);
	if (!hasLiveVmContext(sessionKey)) return undefined;
	const probe = [
		`(() => {`,
		`  const isRows = (x) => [Array.prototype, Set.prototype, Map.prototype].includes(Object.getPrototypeOf(x));`,
		`  const full = new Error("full");`,
		`  let left = ${SNAPSHOT_COST_LIMIT};`,
		`  let cut = false;`,
		`  const spend = (x) => {`,
		`    left -= 1 + (typeof x === "string" ? Math.floor(x.length / ${SNAPSHOT_CHARS_PER_COST}) : 0);`,
		`    if (left < 0) throw full;`,
		`  };`,
		`  const norm = (x, d, whole) => {`,
		`    spend(x);`,
		`    if (x === undefined && d > 0) return null;`,
		`    if (x === null || typeof x === "boolean" || typeof x === "number" || typeof x === "string") return x;`,
		`    if (typeof x !== "object" || d >= 8) throw new TypeError("not plain data");`,
		`    const keyed = [Object.prototype, null].includes(Object.getPrototypeOf(x));`,
		`    if (!keyed && !isRows(x)) throw new TypeError("not plain data");`,
		`    const items = keyed ? Object.keys(x) : x;`,
		`    const inner = whole || (items.size ?? items.length) >= ${SNAPSHOT_SHORT_CONTAINER};`,
		`    const out = [];`,
		`    try {`,
		`      for (const item of items) {`,
		`        if (keyed) spend(item);`,
		`        out.push(keyed ? [item, norm(valueOf(x, item), d + 1, inner)] : norm(item, d + 1, inner));`,
		`      }`,
		`    } catch (error) {`,
		`      if (error !== full || whole || out.length === 0) throw error;`,
		`      cut = true;`,
		`    }`,
		`    return keyed ? Object.fromEntries(out) : out;`,
		`  };`,
		`  const valueOf = (x, key) => {`,
		`    const prop = Object.getOwnPropertyDescriptor(x, key);`,
		`    if (!("value" in prop)) throw new TypeError("not plain data");`,
		`    return prop.value;`,
		`  };`,
		`  const pick = (x, paths) => {`,
		`    const plain = typeof x === "object" && x !== null && [Object.prototype, null].includes(Object.getPrototypeOf(x));`,
		`    if (!plain || paths.some((path) => path.length === 0)) {`,
		`      left = ${SNAPSHOT_COST_LIMIT};`,
		`      return norm(x, 0, false);`,
		`    }`,
		`    const keys = [...new Set(paths.map((path) => path[0]))].filter((key) => Object.hasOwn(x, key));`,
		`    return Object.fromEntries(keys.map((key) => [key, pick(valueOf(x, key), paths.filter((path) => path[0] === key).map((path) => path.slice(1)))]));`,
		`  };`,
		`  let found = "MISS";`,
		`  try {`,
		`    const value = pick(globalThis[${JSON.stringify(ident)}], ${JSON.stringify(paths)});`,
		`    found = JSON.stringify({ value, cut });`,
		`  } catch {}`,
		`  console.log(${JSON.stringify(PY_MARKER)} + found);`,
		`})();`,
	].join("\n");
	try {
		let text = "";
		await jsBackend.execute(probe, {
			cwd: session.sessionManager.getCwd(),
			sessionId: session.getEvalSessionId(),
			sessionFile: session.sessionManager.getSessionFile(),
			kernelOwnerId: ownerId,
			session: toolSession,
			reset: false,
			onChunk: (chunk) => {
				text += chunk;
			},
		});
		return parseSnapshot(text);
	} catch {
		return undefined;
	}
}

type Collected = { readonly calls: readonly BillableCall[]; readonly capped: boolean; readonly unfinished: string | undefined };

function unfinishedReason(run: DryRunResult): string | undefined {
	if (run.capped) return undefined;
	if (!run.ok) return run.error ?? "the dry run failed";
	return run.gaps.length === 0 ? undefined : `the dry run got empty results from ${run.gaps.join(", ")}`;
}

async function collectFlowCalls(
	compiledCode: string,
	goal: PreflightJson,
	knownResults: Readonly<Record<string, Known>>,
	hardCap: number,
	cwd: string,
): Promise<Collected> {
	const result = await runWorkerRequest({
		kind: "flow",
		compiledCode,
		goal,
		knownResults,
		hardCap,
		cwd,
	});
	const billable = result.calls.filter((call): call is BillableCall => call.kind !== "nested_flow");
	return { calls: billable, capped: result.capped, unfinished: unfinishedReason(result) };
}

type FlowRun = { readonly source: string; readonly goal: PreflightJson; readonly known: Readonly<Record<string, Known>> };

function continuedRun(sessionFile: string | undefined): FlowRun | undefined {
	const dir = sessionFile === undefined ? undefined : latestRun(sessionArtifactsDir(sessionFile));
	if (dir === undefined) return undefined;
	const { state, source } = peekRun(dir);
	return { source, goal: preflightJsonSchema.parse(state.goal), known: resultsOf(reduce(state, { kind: "continued" })) };
}

const uncheckedFlow = (unfinished: string): Collected => ({ calls: [], capped: false, unfinished });

async function collectNestedFlow(
	call: Extract<RecordedCall, { readonly kind: "nested_flow" }>,
	load: Load,
	hardCap: number,
	cwd: string,
	sessionFile: string | undefined,
): Promise<Collected> {
	const run = call.op === "continue" ? continuedRun(sessionFile) : { source: null, goal: call.goal, known: {} };
	if (run === undefined) return uncheckedFlow("the cell continues a flow that this session does not have yet");
	const file = call.code === null && call.path !== null ? await load({ kind: "cell", file: call.path }) : undefined;
	const source = call.code ?? (call.path === null ? run.source : file?.code);
	if (source === null || source === undefined) return uncheckedFlow("a flow file the cell starts could not be read");
	const compiled = compileFlow(source);
	if (!compiled.ok) return { calls: [], capped: false, unfinished: undefined };
	return collectFlowCalls(compiled.code, run.goal, run.known, hardCap, cwd);
}

async function expandNestedFlows(
	rawCalls: readonly RecordedCall[],
	initialCapped: boolean,
	load: Load,
	hardCap: number,
	cwd: string,
	sessionFile: string | undefined,
): Promise<Collected> {
	const out: BillableCall[] = [];
	const deadline = Date.now() + NESTED_FLOWS_TIMEOUT_MS;
	const seen = new Map<string, Collected>();
	let capped = initialCapped;
	let unfinished: string | undefined;
	for (const call of rawCalls) {
		if (call.kind !== "nested_flow") {
			out.push(call);
			continue;
		}
		if (capped) continue;
		const id = JSON.stringify(call);
		const known = seen.get(id);
		if (known === undefined && Date.now() >= deadline) {
			unfinished ??= "the cell starts too many different flows to check in time";
			continue;
		}
		const nested = known ?? (await collectNestedFlow(call, load, hardCap, cwd, sessionFile));
		seen.set(id, nested);
		out.push(...nested.calls);
		unfinished ??= nested.unfinished;
		if (nested.capped || out.length >= hardCap) {
			capped = true;
			break;
		}
	}
	return { calls: out, capped, unfinished };
}

export async function preflightFlowCost(options: {
	readonly compiledCode: string;
	readonly goal: Json;
	readonly knownResults: Readonly<Record<string, Known>>;
	readonly session: AgentSession | undefined;
	readonly cwd: string;
	readonly judge: ComplexityJudge;
}): Promise<PreflightVerdict> {
	const limit = effectivePreflightLimit(await readPreflightBudget(options.cwd), options.session);
	const dry = await collectFlowCalls(
		options.compiledCode,
		preflightJsonSchema.parse(options.goal),
		options.knownResults,
		preflightCallCap(limit),
		options.cwd,
	);
	return judgePreflight("flow", await groupCalls(dry.calls, options.session, options.cwd), dry, limit, options.judge);
}

export async function preflightEvalCost(options: {
	readonly language: "py" | "js";
	readonly code: string;
	readonly load: Load;
	readonly ctx: ExtensionContext;
	readonly judge: ComplexityJudge;
}): Promise<PreflightVerdict | undefined> {
	const expanded = await expandEvalSource(options.language, options.code, options.load);
	if (!mayTriggerControlledEvalCalls(expanded)) return undefined;

	const session = callerSession(options.ctx);
	const cwd = options.ctx.cwd;
	const limit = effectivePreflightLimit(await readPreflightBudget(cwd), session);
	const hardCap = preflightCallCap(limit);

	const injected: Record<string, PreflightJson> = {};
	const partial: string[] = [];
	let dry: DryRunResult;

	if (options.language === "js") {
		const slice = sliceJsCell(expanded);
		let wrappedSource = slice.code;
		try {
			wrappedSource = (await wrapCode(slice.code)).source;
		} catch {
			return undefined;
		}
		dry = await runWorkerRequest({ kind: "eval_js", wrappedCode: wrappedSource, hardCap, cwd, injectedGlobals: injected });
		for (let retry = 0; retry < MAX_MISSING_GLOBAL_RETRIES && !dry.ok && !dry.capped && dry.missingGlobal; retry++) {
			const ident = dry.missingGlobal;
			if (Object.hasOwn(injected, ident)) break;
			const snapped = await snapshotJsGlobal(session, ident, slice.pathsOf(ident));
			if (snapped === undefined) break;
			injected[ident] = snapped.value;
			if (snapped.cut) partial.push(ident);
			dry = await runWorkerRequest({ kind: "eval_js", wrappedCode: wrappedSource, hardCap, cwd, injectedGlobals: injected });
		}
	} else {
		const pythonPath = resolvePythonBin(session, cwd);
		dry = await runPythonDry(pythonPath, expanded, cwd, hardCap, injected);
		for (let retry = 0; retry < MAX_MISSING_GLOBAL_RETRIES && !dry.ok && !dry.capped && dry.missingGlobal; retry++) {
			const ident = dry.missingGlobal;
			if (Object.hasOwn(injected, ident)) break;
			const snapped = await snapshotPythonGlobal(session, ident, dry.missingPaths);
			if (snapped === undefined) break;
			injected[ident] = snapped.value;
			if (snapped.cut) partial.push(ident);
			dry = await runPythonDry(pythonPath, expanded, cwd, hardCap, injected);
		}
	}

	const cutNote = partial.length === 0 ? undefined : `the dry run saw only part of ${partial.join(", ")}, too large to copy whole`;
	const reasons = [unfinishedReason(dry), cutNote].filter((reason) => reason !== undefined);
	const ownGap = reasons.length > 0 && (dry.calls.length > 0 || CONTROLLED_CALL.test(expanded)) ? reasons.join("; ") : undefined;
	const sessionFile = options.ctx.sessionManager.getSessionFile();
	const { calls, capped, unfinished } = await expandNestedFlows(dry.calls, dry.capped, options.load, hardCap, cwd, sessionFile);
	const run = { capped, unfinished: ownGap ?? unfinished };
	return judgePreflight("eval", await groupCalls(calls, session, cwd), run, limit, options.judge);
}
