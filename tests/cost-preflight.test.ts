import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import jsBackend, { resolveJsKernelIdentity } from "@oh-my-pi/pi-coding-agent/eval/js/index";
import { executePython } from "@oh-my-pi/pi-coding-agent/eval/py/executor";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { DispatchAsk } from "../extensions/_shared/dispatch-gates.ts";
import { ORCHESTRATOR_AGENT } from "../extensions/_shared/orchestrator.ts";
import { sessionArtifactsDir } from "../extensions/_shared/session-files.ts";
import { PY_SLICER } from "../extensions/flow/cost-preflight-slice-py.ts";
import { registerEvalGuard } from "../extensions/flow/eval-guard.ts";
import { registerFlow } from "../extensions/flow/index.ts";
import { Journal, newRun, passOf } from "../extensions/flow/journal.ts";
import type { KernelPorts } from "../extensions/flow/js-kernel.ts";
import { type Json, type Known, loadCode, PASS_TOOL } from "../extensions/flow/kernel.ts";
import { compileFlow } from "../extensions/flow/types.ts";
import swarm from "../extensions/swarm/index.ts";
import { stubExtensionContext } from "../omomp-shared/host-stub.ts";
import { hostSessions, loadExtension } from "./extension-harness.ts";

const scratch = mkdtempSync(join(tmpdir(), "cost-preflight-"));
const sessions = hostSessions();
let dirs = 0;

afterAll(() => {
	sessions.close();
	rmSync(scratch, { recursive: true, force: true });
});

afterEach(async () => {
	await sessions.disposeAll();
	AgentRegistry.resetGlobalForTests();
});

function workspace(pluginOverrides?: Record<string, unknown>): string {
	const dir = join(scratch, `ws-${++dirs}`);
	mkdirSync(dir, { recursive: true });
	if (pluginOverrides !== undefined) {
		const ompDir = join(dir, ".omp");
		mkdirSync(ompDir, { recursive: true });
		writeFileSync(join(ompDir, "plugin-overrides.json"), JSON.stringify({ settings: { "omp-subagent-ng": pluginOverrides } }));
	}
	return dir;
}

type PassTool = (args: { goal: Json; results: Readonly<Record<string, Known>> }) => unknown;
const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;

function inProcessKernel(): KernelPorts {
	const tools = new Map<string, PassTool>();
	return {
		load: async (source) => {
			const compiled = compileFlow(source);
			if (!compiled.ok) return compiled.problems.join("\n");
			await new AsyncFunction("tool", loadCode(compiled.code))((run: PassTool, { name }: { name: string }) => tools.set(name, run));
			return undefined;
		},
		pass: async (goal, results) => {
			const run = tools.get(PASS_TOOL);
			return run === undefined ? { kind: "lost" } : { kind: "passed", pass: passOf(run({ goal, results })) };
		},
	};
}

function setupSession(options: {
	readonly cwd: string;
	readonly agent?: {
		readonly kind: "main" | "sub";
		readonly id: string;
		readonly name: string;
		readonly depth: number;
		readonly parentId?: string;
	};
}) {
	const identity = options.agent ?? { kind: "main" as const, id: "Main", name: "main", depth: 0 };
	const manager = SessionManager.create(options.cwd, join(scratch, `sessions-${++dirs}`));
	manager.appendSessionInit({ systemPrompt: ["System"], task: "Task", tools: ["eval", "flow", "task", "fork_task"] });
	const settings = Settings.isolated();
	const jobs = new AsyncJobManager({});
	const session = sessions.create({
		agentId: identity.id,
		sessionManager: manager,
		asyncJobManager: jobs,
		settings,
	});
	AgentRegistry.global().register({
		id: identity.id,
		displayName: identity.name,
		kind: identity.kind,
		parentId: identity.parentId,
		status: "running",
		session,
	});
	const ctx = stubExtensionContext({
		agent: identity,
		cwd: options.cwd,
		sessionManager: manager,
	});
	return { session, manager, jobs, ctx };
}

type Judge = { readonly ask: DispatchAsk; readonly prompts: string[] };

function judgeSaying(answer: string | undefined): Judge {
	const prompts: string[] = [];
	return {
		prompts,
		ask: () => async (_system, prompt) => {
			prompts.push(prompt);
			return answer === undefined ? { kind: "unknown", why: "no model" } : { kind: "text", text: answer };
		},
	};
}

async function evalGuard(
	judge: Judge,
	options: { readonly cwd?: string; readonly agent?: Parameters<typeof setupSession>[0]["agent"] } = {},
) {
	const cwd = options.cwd ?? workspace();
	const { ctx, session, manager } = setupSession({ cwd, agent: options.agent });
	const loaded = await loadExtension((pi) => registerEvalGuard(pi, judge.ask), { cwd });
	loaded.runtime.getActiveTools = () => ["read", "bash", "eval", "task", "fork_task", "flow"];
	let calls = 0;
	const run = async (language: "py" | "js", code: string) => {
		const toolCallId = `eval-${++calls}`;
		const input = { language, code };
		const verdict = await loaded.toolCall({ type: "tool_call", toolName: "eval", toolCallId, input }, ctx);
		if (verdict?.block) return { blocked: verdict.reason ?? "", note: undefined };
		const results = await loaded.emit(
			{ type: "tool_result", toolName: "eval", toolCallId, input, content: [], details: undefined, isError: false },
			ctx,
		);
		const note = results.flatMap((result) =>
			typeof result === "object" && result !== null && "additionalContext" in result ? [String(result.additionalContext)] : [],
		)[0];
		return { blocked: undefined, note };
	};
	return { run, cwd, session, artifactsDir: artifactsOf(manager) };
}

function artifactsOf(manager: SessionManager): string {
	const file = manager.getSessionFile();
	if (!file) throw new Error("expected persisted session file");
	return sessionArtifactsDir(file);
}

const flowLoop = (count: number, prefix = "item"): string =>
	`function flow() {\n  const work = agent("flow:worker", "Do the step", { model: "@task-low" });\n  for (let i = 0; i < ${count}; i++) work("${prefix}-" + String(i));\n  return "ok";\n}`;

function finishedRun(artifactsDir: string, count: number): void {
	const journal = Journal.begin(newRun(artifactsDir), flowLoop(count), null);
	for (let i = 0; i < count; i++) {
		const call = {
			kind: "agent" as const,
			role: "flow:worker",
			task: "Do the step",
			model: "@task-low",
			prepare: null,
			inputs: [`item-${i}`],
			types: null,
		};
		journal.add({ kind: "called", n: i + 1, key: `:${Bun.hash(JSON.stringify(call)).toString(36)}#1`, call });
		journal.add({ kind: "settled", n: i + 1, known: { kind: "value", value: "done" } });
	}
	journal.add({ kind: "done", value: "ok" });
}

const textOf = (result: { readonly content: readonly { readonly type: string; readonly text?: string }[] }): string =>
	result.content.map((block) => block.text ?? "").join("\n");

describe("eval cost preflight: large loops are refused before they run", () => {
	const loops: readonly (readonly [string, "py" | "js", string])[] = [
		["completion()", "py", "for a in range(20):\n    for b in range(20):\n        completion(f'{a}-{b}', model='@task-low')"],
		[
			"completion()",
			"js",
			"await Promise.all([...Array(20).keys()].flatMap((a) => [...Array(20).keys()].map((b) => completion(a + '-' + b).wait())));",
		],
		[
			'tool.task("task:low")',
			"py",
			"for a in range(20):\n    for b in range(20):\n        await tool.task(tasks=[{'agent': 'task:low', 'task': f'{a}-{b}'}])",
		],
		[
			'tool.task("task:low")',
			"js",
			"for (let a = 0; a < 20; a++) for (let b = 0; b < 20; b++) await functions.task({ tasks: [{ agent: 'task:low', task: a + '-' + b }] });",
		],
		[
			'tool.fork_task("fork:self")',
			"py",
			"def fan(depth):\n    if depth == 0:\n        return [{'task': 'leaf'}]\n    return fan(depth - 1) + fan(depth - 1)\nawait tool.fork_task({'tasks': fan(9)})",
		],
		["tool.subagent_swarm()", "js", "for (let i = 0; i < 400; i++) await tool.subagent_swarm({ goal: String(i) });"],
		[
			'agent("flow:worker")',
			"js",
			'await tool.flow({ op: "start", code: `function flow() { const w = agent("flow:worker", "work"); for (let i = 0; i < 400; i++) w(String(i)); }` });',
		],
	];
	test.each(loops)("%s in a %s loop", async (label, language, code) => {
		const judge = judgeSaying("1: C");
		const { blocked } = await (await evalGuard(judge)).run(language, code);
		expect(blocked).toStartWith("This eval cell was not run: the dry-run cost preflight scored it at least ");
		expect(blocked).toContain(`- ${label} x `);
		expect(blocked).toContain("complexity C");
		expect(blocked).not.toMatch(/\$|cheaper/);
		expect(judge.prompts).toEqual([]);
	});

	test("a %load script, an endless loop and the sessions of an orchestrator and a child are covered", async () => {
		const cwd = workspace();
		writeFileSync(join(cwd, "burn.py"), "for a in range(400):\n    completion(str(a))\n");
		const orchestrator = { kind: "sub", id: "Orch", name: ORCHESTRATOR_AGENT, depth: 1, parentId: "Main" } as const;
		expect((await (await evalGuard(judgeSaying("1: C"), { cwd, agent: orchestrator })).run("py", "%load burn.py")).blocked).toContain(
			"completion() x ",
		);
		const child = { kind: "sub", id: "Child", name: "task:mid", depth: 1, parentId: "Main" } as const;
		const guard = await evalGuard(judgeSaying("1: C"), { cwd, agent: child });
		expect((await guard.run("js", "while (true) { try { completion('again'); } catch {} }")).blocked).toContain("completion() x >=");
		expect(
			(await guard.run("py", "while True:\n    try:\n        completion('again')\n    except Exception:\n        pass")).blocked,
		).toContain("completion() x >=");
	});
});

describe("eval cost preflight: complexity decides between the bounds", () => {
	const forty = "for i in range(40):\n    completion(f'item {i}', model='@task-low')";

	test.each([
		["C", false],
		["B", false],
		["A", true],
	] as const)("forty calls graded %s: refused is %p, after one question about the one call site", async (grade, refused) => {
		const judge = judgeSaying(`1: ${grade}`);
		const { blocked } = await (await evalGuard(judge)).run("py", forty);
		expect(blocked !== undefined).toBe(refused);
		expect(judge.prompts).toHaveLength(1);
		expect(judge.prompts[0]?.split("\n")).toHaveLength(1);
	});

	test.each([[undefined], ["I cannot tell"], ["2: C"]])("a judge that answers %p counts the calls as A", async (answer) => {
		const { blocked } = await (await evalGuard(judgeSaying(answer))).run("py", forty);
		expect(blocked).toContain("scored it 1.60, over the limit of 1");
		expect(blocked).toContain("- completion() x 40, effort medium, complexity A: ~1,600,080 tokens");
	});

	test("a slow-tier call weighs more than a default one, and input adds to the output estimate", async () => {
		const judge = judgeSaying("1: B");
		const guard = await evalGuard(judge);
		expect((await guard.run("js", "for (let i = 0; i < 40; i++) completion('x', { model: 'slow' });")).blocked).toContain(
			"effort high, complexity B: ~1,200,040 tokens",
		);
		expect((await guard.run("js", "for (let i = 0; i < 40; i++) completion('x'.repeat(40000));")).blocked).toContain(
			"complexity B: ~1,200,000 tokens",
		);
	});

	test("a small batch runs without asking the judge", async () => {
		const judge = judgeSaying("1: A");
		const cell =
			"hs = [completion(f'check {i}') for i in range(4)]\nwait(hs)\nawait tool.task({'tasks': [{'task': 'slice'}]})\nawait tool.flow({'op': 'status'})";
		expect(await (await evalGuard(judge)).run("py", cell)).toEqual({ blocked: undefined, note: undefined });
		expect(judge.prompts).toEqual([]);
	});

	test("judge calls are never counted, however many there are", async () => {
		const judge = judgeSaying("1: A");
		const guard = await evalGuard(judge);
		const py =
			"b = judge_batch([str(i) for i in range(5000)], {'ok': {'type': 'bool', 'instructions': 'ok?'}})\nawait b.drain()\nfor i in range(2000):\n    await judge(str(i), {})\ncompletion('sum up')";
		const js =
			"for (let i = 0; i < 2000; i++) await judge(String(i), {});\nawait judgeBatch(Array(5000).fill('x'), {});\ncompletion('sum up');";
		expect((await guard.run("py", py)).blocked).toBeUndefined();
		expect((await guard.run("js", js)).blocked).toBeUndefined();
		expect(judge.prompts).toEqual([]);
	});
});

describe("eval cost preflight: the dry run leaves nothing behind", () => {
	const hits: string[] = [];
	const server = Bun.serve({
		port: 0,
		fetch: (request) => {
			hits.push(new URL(request.url).pathname);
			return new Response("ok");
		},
	});
	afterAll(() => server.stop(true));

	const effects: readonly (readonly [string, "py" | "js", string])[] = [
		["open", "py", "open('made', 'w').write('x')"],
		["pathlib", "py", "from pathlib import Path\nPath('made').write_text('x')"],
		["os.open", "py", "import os\nos.write(os.open('made', os.O_CREAT | os.O_WRONLY), b'x')"],
		["os.posix_spawn", "py", "import os\nos.waitpid(os.posix_spawn('/usr/bin/touch', ['touch', 'made'], {}), 0)"],
		["subprocess", "py", "import subprocess\nsubprocess.run(['touch', 'made'])"],
		["ctypes", "py", "import ctypes\nctypes.CDLL(None).system(b'touch made')"],
		["sqlite3", "py", "import sqlite3\nsqlite3.connect('made').execute('create table t(x)')"],
		[
			"sqlite3 attach",
			"py",
			"import sqlite3\nc = sqlite3.connect(':memory:')\nc.execute(\"attach 'made' as d\")\nc.execute('create table d.t(x)')",
		],
		["dbm.ndbm", "py", "import dbm.ndbm\ndbm.ndbm.open('made', 'c').close()"],
		[
			"http.client",
			"py",
			`import http.client\nc = http.client.HTTPConnection('127.0.0.1', ${server.port})\nc.request('POST', '/py')\nc.getresponse()`,
		],
		["node:fs", "js", "const fs = await import('node:fs');\nfs.writeFileSync('made', 'x');\nfs.mkdirSync('made-dir');"],
		["fs.promises", "js", "import { writeFile } from 'node:fs/promises';\nawait writeFile('made', 'x');"],
		["Bun.write", "js", "await Bun.write('made', 'x');"],
		["Bun.file().write", "js", "await Bun.file('made').write('x');\nBun.file('made').writer().write('x');"],
		["Bun.$", "js", "await Bun.$`touch made`;"],
		["Bun.spawn", "js", "await Bun.spawn(['touch', 'made']).exited;"],
		["node:child_process", "js", "const { execSync } = await import('node:child_process');\nexecSync('touch made');"],
		["bun:sqlite", "js", "const { Database } = await import('bun:sqlite');\nnew Database('made').run('create table t(x)');"],
		["globalThis.Bun", "js", "await globalThis.Bun.$`touch made`;\nawait self.Bun.write('made', 'x');"],
		["process", "js", "process.getBuiltinModule('fs').writeFileSync('made', 'x');"],
		["fetch", "js", `await fetch('http://127.0.0.1:${server.port}/fetch', { method: 'POST' });`],
		[
			"node:http",
			"js",
			`const http = await import('node:http');\nhttp.request('http://127.0.0.1:${server.port}/http', { method: 'POST' }).end();`,
		],
	];
	test.each(effects)("%s in a %s cell", async (_name, language, code) => {
		const guard = await evalGuard(judgeSaying("1: C"));
		const before = readdirSync(guard.cwd);
		const cell =
			language === "py"
				? `exec('')\nfor i in range(400):\n    completion(str(i))\n${code}`
				: `void globalThis;\nfor (let i = 0; i < 400; i++) completion(String(i));\n${code}`;
		const { blocked } = await guard.run(language, cell);
		expect(blocked).toContain("completion() x 400");
		expect(readdirSync(guard.cwd)).toEqual(before);
		expect(existsSync("made")).toBe(false);
		expect(hits).toEqual([]);
	});

	test.each([
		["os.fork", "import os\npid = os.fork()", /does not allow os\.fork/],
		[
			"multiprocessing",
			"import multiprocessing\np = multiprocessing.Process(target=print)\np.start()\np.join()",
			/does not (allow os\.fork|start processes|load _multiprocessing)/,
		],
		[
			"ProcessPoolExecutor",
			"from concurrent.futures import ProcessPoolExecutor\nwith ProcessPoolExecutor(1) as pool:\n    pool.submit(print).result()",
			/multiprocessing/,
		],
	])("%s starts no process, and the model learns why the check stopped there", async (_name, code, cause) => {
		const { blocked, note } = await (await evalGuard(judgeSaying("1: C"))).run("py", `exec('')\ncompletion('x')\n${code}`);
		expect(blocked).toBeUndefined();
		expect(note).toMatch(cause);
	});

	test("a cell that uses a module the dry run does not load is still counted", async () => {
		const guard = await evalGuard(judgeSaying("1: C"));
		const cell = (count: number) =>
			`import sqlite3\ndb = sqlite3.connect(':memory:')\ndb.execute('create table t(x)')\nfor i in range(${count}):\n    completion(str(i))`;
		expect((await guard.run("py", cell(400))).blocked).toContain("completion() x 400");
		expect(await guard.run("py", cell(1))).toEqual({ blocked: undefined, note: undefined });
		const stored = "import sqlite3\nfor row in sqlite3.connect('jobs.db').execute('select * from jobs'):\n    completion(str(row))";
		expect((await guard.run("py", stored)).note).toContain("import _sqlite3");
		const fallback =
			"import json\ntry:\n    import sqlite3 as store\nexcept ImportError:\n    store = None\nfor i in range(400 if store is None else 0):\n    completion(str(i))";
		expect((await guard.run("py", fallback)).blocked).toContain("completion() x 400");
		const whole =
			"try:\n    import sqlite3\n    for i in range(400):\n        completion(str(i))\nexcept Exception as error:\n    print(error)";
		expect((await guard.run("py", whole)).blocked).toContain("completion() x 400");
	});

	test("local files stay readable, so a loop over their content is counted", async () => {
		const cwd = workspace();
		writeFileSync(join(cwd, "items.json"), JSON.stringify(Array.from({ length: 400 }, (_, i) => i)));
		const guard = await evalGuard(judgeSaying("1: C"), { cwd });
		const cells = [
			["py", "import json\nfor i in json.load(open('items.json')):\n    completion(str(i))"],
			["js", "for (const i of JSON.parse(await read('items.json'))) completion(String(i));"],
			["js", "for (const i of await Bun.file('items.json').json()) completion(String(i));"],
			[
				"js",
				`const fs = require('fs');\nfor (const i of JSON.parse(fs.readFileSync(${JSON.stringify(join(cwd, "items.json"))}, 'utf8'))) completion(String(i));`,
			],
		] as const;
		for (const [language, code] of cells) expect((await guard.run(language, code)).blocked).toContain("completion() x ");
	});
});

describe("eval cost preflight: a dry run that cannot finish lets the cell run and says so", () => {
	const unfinished: readonly (readonly [string, "py" | "js", string, string])[] = [
		["a name from an earlier cell", "py", "for item in plan_items():\n    completion(item)", "plan_items"],
		["a name from an earlier cell", "js", "for (const item of planItems()) completion(item);", "planItems"],
		["a loop over command output", "js", "for (const line of (await sh('ls')).split('\\n')) completion(line);", "sh()"],
		[
			"a loop over command output",
			"py",
			"import subprocess\nfor line in subprocess.check_output(['ls'], text=True).splitlines():\n    completion(line)",
			"subprocess",
		],
		["a loop that never ends", "js", "let n = 0;\nwhile (true) n++;\ncompletion(String(n));", "timed out"],
	];
	test.each(unfinished)("%s in %s", async (_name, language, code, cause) => {
		const { blocked, note } = await (await evalGuard(judgeSaying("1: C"))).run(language, code);
		expect(blocked).toBeUndefined();
		expect(note).toStartWith("The cost preflight could not finish on this call");
		expect(note).toContain(cause);
	});

	test.each([
		["raises", "py", "for i in range(400):\n    completion(str(i))\nraise ValueError('later')"],
		[
			"polls for a file",
			"py",
			"import os, time\nfor i in range(400):\n    completion(str(i))\nwhile not os.path.exists('done'):\n    time.sleep(1)",
		],
		[
			"polls for a file",
			"js",
			"for (let i = 0; i < 400; i++) completion(String(i));\nwhile (!(await Bun.file('done').exists())) await Bun.sleep(1000);",
		],
		["never yields", "js", "for (let i = 0; i < 400; i++) completion(String(i));\nwhile (true) {}"],
	] as const)("calls made before a cell that %s still count in %s", async (_name, language, code) => {
		expect((await (await evalGuard(judgeSaying("1: C"))).run(language, code)).blocked).toContain("completion() x 400");
	});

	test.each([
		[
			"py",
			"a helper that fills the list",
			"out = []\ndef add(n):\n    out.append(n)\nfor i in range(400):\n    add(i)\nfor x in out:\n    completion(str(x))",
		],
		["py", "a list filled under another name", "a = []\nb = a\nb.extend(range(400))\nfor x in a:\n    completion(str(x))"],
		[
			"py",
			"a method that fills an outer list",
			"out = []\nclass A:\n    def go(self, n): out.append(n)\na = A()\nfor i in range(400): a.go(i)\nfor x in out: completion(str(x))",
		],
		[
			"py",
			"coroutines gathered later",
			"import asyncio\nasync def ask(x):\n    return completion(x)\ntasks = []\nfor i in range(400): tasks.append(ask(str(i)))\nawait asyncio.gather(*tasks)",
		],
		["py", "a generator consumed later", "calls = (completion(str(i)) for i in range(400))\nn = 0\ndone = list(calls)"],
		["py", "an except branch", "n = 0\ntry:\n    n = int('x')\nexcept ValueError:\n    for i in range(400): completion(str(i))"],
		["py", "code it cannot trace", "xs = []\nexec('xs.extend(range(400))')\nfor x in xs: completion(str(x))"],
		[
			"js",
			"a helper that fills the list",
			"const out = [];\nconst add = (n) => { out.push(n); };\nfor (let i = 0; i < 400; i++) add(i);\nfor (const x of out) completion(String(x));",
		],
		["js", "a function declared after its use", "for (let i = 0; i < 400; i++) ask(i);\nfunction ask(x) { return completion(String(x)); }"],
		[
			"js",
			"promises awaited later",
			"const ask = async (r) => { await Bun.sleep(1); return completion(r); };\nconst ps = Array(400).fill('r').map(ask);\nawait Promise.all(ps);",
		],
		[
			"js",
			"a field set by an earlier loop",
			"const rows = Array.from({ length: 200 }, () => ({}));\nfor (const r of rows) r.n = 2;\nfor (const r of rows) for (let k = 0; k < r.n; k++) completion('x');",
		],
		[
			"js",
			"a line that relied on a dropped one ending it",
			"const list = Array(400).fill('r')\nconsole.log('x')\n;[1].map(() => 1)\nlist.map(completion)",
		],
		[
			"py",
			"a global counter that ends the loop",
			"done = 0\ndef ask():\n    global done\n    done += 1\n    completion('step')\nwhile done < 400:\n    ask()",
		],
		["py", "a generator", "def rows():\n    completion('plan')\n    for i in range(400): yield i\nfor i in rows(): completion(str(i))"],
		[
			"py",
			"a validation that triggers a retry",
			"import json\nfor i in range(100):\n    for attempt in range(4):\n        try:\n            r = completion(str(i)).wait()\n            json.loads(r)\n            break\n        except ValueError as e:\n            print('retry', e)",
		],
		[
			"py",
			"a check after the call that decides whether to retry",
			"for i in range(100):\n    for attempt in range(4):\n        r = completion(str(i)).wait()\n        try:\n            assert r.startswith('{'), r\n            break\n        except AssertionError:\n            print('again')",
		],
		[
			"js",
			"a check after the call that decides whether to retry",
			"for (let i = 0; i < 100; i++) {\n  for (let a = 0; a < 4; a++) {\n    const r = await completion(String(i));\n    try {\n      JSON.parse(r);\n      break;\n    } catch {\n      console.log('again');\n    }\n  }\n}",
		],
		["py", "a generator consumed by print", "outs = (completion(str(i)).wait() for i in range(400))\nprint('\\n'.join(outs))"],
		[
			"js",
			"a generator consumed by console.log",
			"function* drafts() { for (let i = 0; i < 400; i++) yield completion(String(i)); }\nconst it = drafts();\nconsole.log([...it]);",
		],
		[
			"py",
			"a printed check that decides whether to retry",
			"import json\nfor i in range(100):\n    for attempt in range(4):\n        try:\n            print(json.loads(completion(str(i)).wait())['title'])\n            break\n        except (ValueError, KeyError):\n            pass",
		],
		[
			"js",
			"a logged check that decides whether to retry",
			"for (let i = 0; i < 100; i++) {\n  for (let a = 0; a < 4; a++) {\n    try {\n      const r = await completion(String(i));\n      console.log(JSON.parse(r).title);\n      break;\n    } catch {}\n  }\n}",
		],
		[
			"py",
			"a missing file that leads to a call",
			"import os\nfor i in range(400):\n    try:\n        os.stat(f'out/{i}.txt')\n    except FileNotFoundError:\n        completion(str(i))",
		],
		[
			"js",
			"a missing file that leads to a call",
			"for (let i = 0; i < 400; i++) {\n  try {\n    await Bun.file('out/' + i + '.txt').text();\n  } catch {\n    await completion(String(i));\n  }\n}",
		],
		[
			"py",
			"errors swallowed by suppress",
			"import json, contextlib\nfor i in range(100):\n    for attempt in range(4):\n        with contextlib.suppress(ValueError):\n            r = completion(str(i)).wait()\n            json.loads(r)\n            break",
		],
		[
			"py",
			"errors returned by gather",
			"import asyncio, json\nasync def ask(p):\n    r = completion(p).wait()\n    json.loads(r)\n    return r\ntodo = [str(i) for i in range(100)]\nfor attempt in range(4):\n    res = await asyncio.gather(*(ask(p) for p in todo), return_exceptions=True)\n    todo = [p for p, r in zip(todo, res) if isinstance(r, Exception)]",
		],
		[
			"js",
			"errors returned by allSettled",
			"const ask = async (p) => {\n  const r = await completion(p);\n  JSON.parse(r);\n  return r;\n};\nlet todo = Array.from({ length: 100 }, (_, i) => String(i));\nfor (let a = 0; a < 4; a++) {\n  const res = await Promise.allSettled(todo.map(ask));\n  todo = todo.filter((_, i) => res[i].status === 'rejected');\n}",
		],
		[
			"js",
			"errors swallowed by the second argument of then()",
			"const ask = async (p) => {\n  const r = await completion(p);\n  JSON.parse(r);\n  return r;\n};\nfor (let i = 0; i < 100; i++) {\n  for (let a = 0; a < 4; a++) {\n    const ok = await ask(String(i)).then(() => true, () => false);\n    if (ok) break;\n  }\n}",
		],
		[
			"js",
			"a validation inside a retried helper",
			"const ask = async (p) => {\n  const r = await completion(p);\n  JSON.parse(r);\n  return r;\n};\nfor (let i = 0; i < 100; i++) {\n  for (let a = 0; a < 4; a++) {\n    try {\n      await ask(String(i));\n      break;\n    } catch {}\n  }\n}",
		],
		[
			"js",
			"errors swallowed by catch()",
			"const ask = async (p) => {\n  const r = await completion(p);\n  JSON.parse(r);\n  return r;\n};\nfor (let i = 0; i < 100; i++) {\n  for (let a = 0; a < 4; a++) {\n    if (await ask(String(i)).catch(() => null)) break;\n  }\n}",
		],
		[
			"py",
			"a function returned by an awaited one",
			"async def make():\n    return lambda p: completion(p)\nask = await make()\nfor i in range(400): ask(str(i))",
		],
		[
			"py",
			"a validation inside a retried helper",
			"import json\ndef ask(p):\n    r = completion(p).wait()\n    json.loads(r)\n    return r\nfor i in range(100):\n    for attempt in range(4):\n        try:\n            ask(str(i))\n            break\n        except ValueError:\n            pass",
		],
		[
			"py",
			"lambda defaults",
			"jobs = []\nfor i in range(400):\n    text = f'do {i}'\n    jobs.append(lambda text=text: completion(text))\nfor j in jobs: j()",
		],
		[
			"py",
			"a decorator that registers functions",
			"steps = []\ndef step(f):\n    steps.append(f)\n    return f\n@step\ndef a():\n    for i in range(400): completion(str(i))\nfor s in steps: s()",
		],
		[
			"py",
			"a list passed to a helper that also calls",
			"done = []\ndef ask(found, x):\n    completion(x)\n    found.append('ok')\nwhile len(done) < 400: ask(done, 'next')",
		],
		[
			"js",
			"a field set through this",
			"class Job {\n  n = 0;\n  async step() {\n    await completion('next');\n    this.n += 1;\n  }\n}\nconst job = new Job();\nwhile (job.n < 400) await job.step();",
		],
		[
			"js",
			"a generator",
			"async function* rows() {\n  await completion('plan');\n  for (let i = 0; i < 400; i++) yield 'row';\n}\nfor await (const row of rows()) completion(row);",
		],
		[
			"js",
			"a validation that triggers a retry",
			"for (let i = 0; i < 100; i++) {\n  for (let a = 0; a < 4; a++) {\n    try {\n      const r = await completion(String(i));\n      JSON.parse(r);\n      break;\n    } catch (e) {\n      console.log('retry', e);\n    }\n  }\n}",
		],
		[
			"js",
			"fields set by a loop inside a callback",
			"const groups = Array.from({ length: 20 }, () => ({ rows: Array.from({ length: 10 }, () => ({})) }));\ngroups.forEach((g) => { for (const r of g.rows) r.n = 2; });\nfor (const g of groups) for (const r of g.rows) for (let k = 0; k < r.n; k++) completion('x');",
		],
		[
			"js",
			"code it cannot trace",
			"const xs = [];\neval(\"for (let i = 0; i < 400; i++) xs.push('r')\");\nfor (const x of xs) completion(x);",
		],
		[
			"py",
			"deep nesting",
			`${Array.from({ length: 40 }, (_, d) => `${" ".repeat(d)}if True:\n`).join("")}${" ".repeat(40)}for i in range(400): completion(str(i))`,
		],
		["js", "deep nesting", `${"if (true) {\n".repeat(40)}for (let i = 0; i < 400; i++) completion(String(i));\n${"}\n".repeat(40)}`],
	] as const)("calls that depend on other statements are all counted in %s: %s", async (language, _name, code) => {
		expect((await (await evalGuard(judgeSaying("1: C"))).run(language, code)).blocked).toContain("completion() x 400");
	});

	test.each([
		[
			"py",
			"import subprocess, time, urllib.request\nstart = time.time()\nwhile time.time() - start < 6:\n    pass\nsubprocess.run(['git', 'push'])\nurllib.request.urlopen('http://127.0.0.1:9')\nprint(missing_report)\nfor i in range(3):\n    completion(str(i))\nraise ValueError('later')",
		],
		[
			"js",
			"const start = Date.now();\nwhile (Date.now() - start < 6000) {}\nawait sh('git push');\nawait fetch('http://127.0.0.1:9');\nconsole.log(missingReport);\nfor (let i = 0; i < 3; i++) completion(String(i));\nthrow new Error('later');",
		],
	] as const)("statements the calls do not depend on neither delay nor blur the check in %s", async (language, code) => {
		expect(await (await evalGuard(judgeSaying("1: C"))).run(language, code)).toEqual({ blocked: undefined, note: undefined });
	});

	test.each([
		[
			"py",
			"unrelated work inside the loop and the function that call",
			"import time\ndef ask(p):\n    start = time.time()\n    while time.time() - start < 6:\n        pass\n    return completion(p)\nfor i in range(3):\n    begin = time.time()\n    while time.time() - begin < 6:\n        pass\n    ask(str(i))",
		],
		[
			"js",
			"unrelated work inside the loop and the function that call",
			"const ask = (p) => {\n  const start = Date.now();\n  while (Date.now() - start < 6000) {}\n  return completion(p);\n};\nfor (let i = 0; i < 3; i++) {\n  const begin = Date.now();\n  while (Date.now() - begin < 6000) {}\n  ask(String(i));\n}",
		],
		[
			"py",
			"a queue drained by a value that is only printed",
			"import queue\nq = queue.Queue()\nfor i in range(3): q.put(i)\nwhile not q.empty():\n    job = q.get(False)\n    print('running', job)\n    completion('next')",
		],
		[
			"py",
			"an early return in a match",
			"def ask(p, mode):\n    match mode:\n        case 'dry':\n            return None\n    return completion(p)\nfor i in range(400): ask(str(i), 'dry')",
		],
		[
			"js",
			"an early return in a switch",
			"const ask = (p, mode) => {\n  switch (mode) {\n    case 'dry': return null;\n  }\n  return completion(p);\n};\nfor (let i = 0; i < 400; i++) ask(String(i), 'dry');",
		],
		[
			"js",
			"a counter kept in this",
			"const loop = {\n  n: 0,\n  async run() {\n    while (this.n < 3) {\n      await completion('step');\n      this.n += 1;\n    }\n  },\n};\nawait loop.run();",
		],
	] as const)("a small %s cell runs without a note: %s", async (language, _name, code) => {
		expect(await (await evalGuard(judgeSaying("1: C"))).run(language, code)).toEqual({ blocked: undefined, note: undefined });
	});

	test("an assert that limits the prompts stops the dry run as it stops the cell", async () => {
		const guard = await evalGuard(judgeSaying("1: C"));
		const cell = "prompts = [str(i) for i in range(400)]\nassert len(prompts) <= 20, 'too many prompts'\nfor p in prompts: completion(p)";
		const { blocked, note } = await guard.run("py", cell);
		expect(blocked).toBeUndefined();
		expect(note).toContain("too many prompts");
	});

	test("statements that change where Python finds modules and files are part of the check", async () => {
		const cwd = workspace();
		mkdirSync(join(cwd, "lib"));
		writeFileSync(join(cwd, "lib", "my_jobs.py"), "JOBS = [str(i) for i in range(400)]\n");
		writeFileSync(join(cwd, "lib", "rows.json"), JSON.stringify(Array(400).fill("a")));
		const guard = await evalGuard(judgeSaying("1: C"), { cwd });
		for (const code of [
			"import sys\nsys.path.insert(0, 'lib')\nfrom my_jobs import JOBS\nfor j in JOBS: completion(j)",
			"import os, json\nos.chdir('lib')\nfor r in json.load(open('rows.json')): completion(r)",
		])
			expect((await guard.run("py", code)).blocked).toContain("completion() x 400");
	});

	test("imports that only annotations use stay, since Python before 3.14 evaluates them", () => {
		const cell =
			"from typing import List\nfrom pathlib import Path\njobs: List[str] = ['a']\ndef ask(p: Path):\n    return completion(p)\nfor j in jobs: ask(j)";

		const sliced = Bun.spawnSync(["python3", "-c", `${PY_SLICER}\nprint(ast.unparse(_slice_cell(ast.parse(${JSON.stringify(cell)}))))`]);

		expect(sliced.stdout.toString()).toContain("from typing import List");
		expect(sliced.stdout.toString()).toContain("from pathlib import Path");
	});

	test("a generator of an earlier Python cell is left for the cell itself, a list is counted", async () => {
		const guard = await evalGuard(judgeSaying("1: C"));
		const owner = `preflight-py-${guard.cwd}`;
		Object.assign(guard.session, { getEvalKernelOwnerId: () => owner });
		const kernel = (code: string) => executePython(code, { cwd: guard.cwd, sessionId: owner, kernelOwnerId: owner, kernelMode: "session" });
		await kernel(
			"rows = [str(i) for i in range(400)]\nmany = range(10**9)\nstore = {'q': ['a'] * 3, 'n': range(10**9)}\nwide = [{f'f{n}': 'v' for n in range(12)} for _ in range(30000)]\nvectors = [{'text': 'v', 'at': [0.5] * 1536} for _ in range(400)]\ncolumns = {'at': [[0.5] * 1536 for _ in range(1000)], 'text': ['v'] * 1000}\nitems = (r for r in rows[:3])\nboxed = {'items': items}",
		);
		expect((await guard.run("py", "for row in rows:\n    completion(row)")).blocked).toContain("completion() x 400");
		expect((await guard.run("py", "for n in many:\n    completion(str(n))")).blocked).toContain("completion() x ");
		expect((await guard.run("py", "for prompt in [row['f11'] for row in wide]:\n    completion(prompt)")).blocked).toContain(
			"completion() x ",
		);
		expect((await guard.run("py", "for n in store['n']:\n    completion(str(n))")).blocked).toContain("completion() x ");
		expect((await guard.run("py", "for row in vectors:\n    completion(row['text'])")).blocked).toContain("completion() x 400");
		expect((await guard.run("py", "for text in columns['text']:\n    completion(text)")).blocked).toContain("completion() x ");
		expect((await guard.run("py", "list(map(completion, columns.get('text')))")).blocked).toContain("completion() x ");
		expect(await guard.run("py", "print(len(columns['at']))\ncompletion(columns['text'][0])")).toEqual({
			blocked: undefined,
			note: undefined,
		});
		expect((await guard.run("py", "completion(str(many[5000000]))")).note).toMatch(/IndexError.*only part of many/);
		expect((await guard.run("py", "completion(str(max(many)))")).note).toContain("only part of many");
		expect((await guard.run("py", "for item in items:\n    completion(item)")).note).toContain("items");
		expect((await guard.run("py", "for item in boxed['items']:\n    completion(item)")).note).toContain("boxed");
		expect((await guard.run("py", "list(map(completion, boxed['items']))")).note).toContain("boxed");
		expect((await kernel("print(list(items), '__omp_probe' in globals())")).output).toContain("['0', '1', '2'] False");
	}, 30_000);

	test("a generator of an earlier JS cell is left for the cell itself, an array is counted", async () => {
		const guard = await evalGuard(judgeSaying("1: C"));
		const id = `preflight-js-${guard.cwd}`;
		const toolSession: Parameters<typeof resolveJsKernelIdentity>[0] = Object.assign(Object.create(null), {
			cwd: guard.cwd,
			settings: Settings.isolated(),
			getSessionFile: () => null,
			getSessionId: () => id,
			getEvalSessionId: () => id,
			getEvalKernelOwnerId: () => id,
		});
		Object.assign(guard.session, {
			getToolByName: (name: string) => (name === "eval" ? { session: toolSession } : undefined),
			getEvalSessionId: () => id,
		});
		const kernel = (code: string) =>
			jsBackend.execute(code, {
				cwd: guard.cwd,
				sessionId: id,
				sessionFile: undefined,
				kernelOwnerId: resolveJsKernelIdentity(toolSession).ownerId,
				session: toolSession,
				reset: false,
				onChunk: () => {},
			});
		await kernel(
			"globalThis.rows = Array.from({ length: 400 }, (_, i) => ({ id: String(i), note: undefined }));\nglobalThis.wide = Array.from({ length: 250000 }, () => ({ a: 'v', b: 'v', c: 'v' }));\nglobalThis.columns = { at: Array.from({ length: 1000 }, () => Array(1536).fill(0.5)), text: Array(1000).fill('v') };\nglobalThis.binary = { bytes: new Uint8Array(20e6), qs: ['a'] };\nglobalThis.items = (function* () { yield 'a'; yield 'b'; })();",
		);
		expect((await guard.run("js", "for (const row of rows) completion(row.id);")).blocked).toContain("completion() x 400");
		expect((await guard.run("js", "for (const p of wide.map((row) => row.c.trim())) completion(p);")).blocked).toContain("completion() x ");
		expect((await guard.run("js", "for (const text of columns.text) completion(text);")).blocked).toContain("completion() x ");
		expect((await guard.run("js", "const { text } = columns;\ntext.map(completion);")).blocked).toContain("completion() x ");
		expect((await guard.run("js", "const { task: start } = tool;\n[...items].map(start);")).note).toContain("items");
		expect((await guard.run("js", "for (const task of wide) task.a;")).note).toBeUndefined();
		expect(await guard.run("js", "for (const q of binary.qs) completion(q);")).toEqual({ blocked: undefined, note: undefined });
		expect((await guard.run("js", "for (const b of binary.bytes) completion(String(b));")).note).toContain("binary is not defined");
		expect((await guard.run("js", "completion(String(wide.length));")).note).toContain("only part of wide");
		expect((await guard.run("js", "for (const item of items) completion(item);")).note).toContain("items");
		expect((await kernel("console.log(JSON.stringify([...items]))")).output).toContain('["a","b"]');
	}, 30_000);

	test.each([
		["one flow", `'function flow() { return sh("true"); }'`],
		["a new flow each time", "'function flow() { return ' + ++n + '; }'"],
	])(
		"a cell that starts %s until it is accepted runs, with the note",
		async (_name, code) => {
			const cell = `let n = 0;\nfor (;;) {\n  const r = await tool.flow({ op: "start", code: ${code} });\n  if (r.details.accepted) break;\n}`;
			const { blocked, note } = await (await evalGuard(judgeSaying("1: C"))).run("js", cell);
			expect(blocked).toBeUndefined();
			expect(note).toContain("timed out");
		},
		20_000,
	);

	test("tool.flow continue in a cell counts only calls without a result, also without a new file", async () => {
		const guard = await evalGuard(judgeSaying("1: C"));
		expect((await guard.run("js", 'await tool.flow({ op: "continue" });')).note).toContain("does not have yet");
		finishedRun(guard.artifactsDir, 400);
		const withCode = (code: string) => `await tool.flow({ op: "continue", code: ${JSON.stringify(code)} });`;
		expect(await guard.run("js", 'await tool.flow({ op: "continue" });')).toEqual({ blocked: undefined, note: undefined });
		expect(await guard.run("py", "await tool.flow(op='continue')")).toEqual({ blocked: undefined, note: undefined });
		expect(await guard.run("js", withCode(flowLoop(400)))).toEqual({ blocked: undefined, note: undefined });
		expect((await guard.run("js", withCode(flowLoop(400, "new")))).blocked).toContain('agent("flow:worker") x ');
		Journal.begin(newRun(guard.artifactsDir), flowLoop(400), null).add({ kind: "stopped", reason: "stopped by the model" });
		expect((await guard.run("py", "await tool.flow(op='continue')")).blocked).toContain('agent("flow:worker") x ');
	});
});

describe("flow cost preflight", () => {
	async function flowSession(judge: Judge) {
		const cwd = workspace();
		const { manager, jobs, ctx } = setupSession({ cwd });
		const loaded = await loadExtension((pi) => registerFlow(pi, inProcessKernel, judge.ask), { cwd });
		const flow = (params: Record<string, unknown>) => loaded.tool("flow").execute("flow-1", params, undefined, undefined, ctx);
		return { flow, jobs, artifactsDir: artifactsOf(manager) };
	}

	test("start refuses a large loop without a run directory or a job", async () => {
		const { flow, jobs, artifactsDir } = await flowSession(judgeSaying("1: C"));
		const refused = await flow({ op: "start", code: flowLoop(400) });
		expect(refused.isError).toBe(true);
		expect(refused.details).toMatchObject({ accepted: false });
		expect(textOf(refused)).toContain("This flow was not started: the dry-run cost preflight scored it at least ");
		expect(textOf(refused)).toContain('- agent("flow:worker") x ');
		expect(jobs.getAllJobs()).toHaveLength(0);
		expect(existsSync(join(artifactsDir, "flow-1"))).toBe(false);
	});

	test("start refuses a large loop followed by polling a command", async () => {
		const { flow, jobs } = await flowSession(judgeSaying("1: C"));
		const code = flowLoop(400).replace('return "ok"', 'while (sh("cat status") !== "ready") {}');
		const refused = await flow({ op: "start", code });
		expect(textOf(refused)).toContain('- agent("flow:worker") x 400');
		expect(jobs.getAllJobs()).toHaveLength(0);
	});

	test("start runs a flow without agent calls, and says when sh() output was missing from the check", async () => {
		const { flow, jobs } = await flowSession(judgeSaying("1: C"));
		const started = await flow({ op: "start", code: 'function flow() { return sh("true"); }' });
		expect(started.isError).not.toBe(true);
		expect(textOf(started)).toContain("the dry run got empty results from sh()");
		await Promise.all(jobs.getAllJobs().map((job) => job.promise));
	});

	test("continue counts only calls without a result", async () => {
		const { flow, jobs, artifactsDir } = await flowSession(judgeSaying("1: C"));
		finishedRun(artifactsDir, 400);

		const refused = await flow({ op: "continue", code: flowLoop(400, "new") });
		expect(refused.isError).toBe(true);
		expect(jobs.getAllJobs()).toHaveLength(0);

		const accepted = await flow({ op: "continue", code: flowLoop(400) });
		expect(accepted.isError).not.toBe(true);
		await Promise.all(jobs.getAllJobs().map((job) => job.promise));
	});
});

describe("cost preflight limits", () => {
	const ten = "for i in range(10):\n    completion(str(i))";

	test("preflight.budget moves the limit both ways", async () => {
		const tight = await evalGuard(judgeSaying("1: C"), { cwd: workspace({ "preflight.budget": 20_000 }) });
		expect((await tight.run("py", ten)).blocked).toContain("against 20,000 from `preflight.budget`");
		const loose = await evalGuard(judgeSaying("1: C"), { cwd: workspace({ "preflight.budget": 100_000_000 }) });
		expect((await loose.run("py", "for i in range(400):\n    completion(str(i))")).blocked).toBeUndefined();
	});

	test.each([
		["turn_budget", { getTurnBudget: () => ({ total: 5_000, spent: 4_500, hard: true }) }],
		["goal_budget", { getGoalModeState: () => ({ enabled: true, goal: { tokenBudget: 5_000, tokensUsed: 4_600 } }) }],
	])("what is left of a hard %s is the limit when it is smaller", async (source, toolSession) => {
		const guard = await evalGuard(judgeSaying("1: C"));
		Object.assign(guard.session, { getToolByName: (name: string) => (name === "eval" ? { session: toolSession } : undefined) });
		expect((await guard.run("py", ten)).blocked).toContain(`from \`${source}\``);
	});
});

describe("guards that stay as they were", () => {
	test("plain cells, agent()/workpool() refusals, the orchestrator's completion() gate and flow status", async () => {
		const cwd = workspace();
		const orch = setupSession({
			cwd,
			agent: { kind: "sub", id: "OrchPreserved", name: ORCHESTRATOR_AGENT, depth: 1, parentId: "Main" },
		});
		const judge = judgeSaying("1: C");
		const flowExt = await loadExtension((pi) => registerFlow(pi, inProcessKernel, judge.ask), { cwd });
		flowExt.runtime.getActiveTools = () => ["read", "eval", "flow", "task"];
		const swarmExt = await loadExtension(swarm, { cwd });
		const runBothHooks = async (code: string) => {
			const event = { type: "tool_call" as const, toolName: "eval", toolCallId: "e-both", input: { language: "py", code } };
			const first = await flowExt.toolCall(event, orch.ctx);
			return first?.block ? first : swarmExt.toolCall(event, orch.ctx);
		};

		expect(await runBothHooks("xs = [i * i for i in range(50)]\nprint(sum(xs))")).toBeUndefined();
		const refusal = await runBothHooks('agent("do slice")');
		expect(refusal?.reason).toContain("`agent()` from the eval prelude");
		const badModel = await runBothHooks('completion("one shot", model="@task:low")');
		expect(badModel?.reason).toContain("swarm:orchestrator blocked `eval`");

		const status = await flowExt.tool("flow").execute("f-st", { op: "status" }, undefined, undefined, orch.ctx);
		expect(status.isError).not.toBe(true);
	});
});
