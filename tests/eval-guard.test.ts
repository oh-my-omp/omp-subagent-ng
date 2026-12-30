import { describe, expect, test } from "bun:test";
import {
	inspectEval,
	type Load,
	type LoadTarget,
	normalizePython,
	pythonCallee,
	registerEvalGuard,
} from "../extensions/flow/eval-guard.ts";
import { stubExtensionContext } from "../omomp-shared/host-stub.ts";
import { loadExtension } from "./extension-harness.ts";

const DISPATCH_PY = 'for key in keys:\n    handles[key] = agent(brief, agent="task:free1", label=key)';

function files(entries: Record<string, string>): { load: Load; asked: LoadTarget[] } {
	const asked: LoadTarget[] = [];
	const load: Load = async (target) => {
		asked.push(target);
		const code = entries[target.file];
		return code === undefined ? null : { path: `/abs/${target.file}`, code };
	};
	return { load, asked };
}

const none = files({}).load;
const py = (code: string, load: Load = none) => inspectEval("eval", { language: "py", code }, load, "flow");
const js = (code: string, load: Load = none) => inspectEval("eval", { language: "js", code }, load, "flow");

describe("eval guard: calls in the cell", () => {
	test("the reported Python dispatch cell is refused, naming agent() and help://flow/file", async () => {
		const reason = await py(
			'handles = {}\nfor key in packets:\n    handles[key] = agent(brief.format(path=f"local://compact-eval/{key}.md", key=key), agent="task:free1", label=f"Judge-{key}", schema=schema)',
		);
		expect(reason).toContain("`agent()`");
		expect(reason).not.toContain("`workpool()`");
		expect(reason?.split("\n").at(-1)).toBe("help://flow/file");
	});

	test("a cell calling both names both, in either language", async () => {
		expect(await py('h = agent("x")\np = workpool("task:low")')).toContain("`agent()` and `workpool()`");
		expect(await js('const h = await agent("x");\nconst p = await workpool("task:low", { name: "p" });')).toContain(
			"`agent()` and `workpool()`",
		);
	});

	test("JS calls through globalThis and inside template interpolations are refused", async () => {
		expect(await js('await globalThis.workpool("task:low");')).toContain("`workpool()`");
		// biome-ignore lint/suspicious/noTemplateCurlyInString: the cell source holds a JS template literal
		expect(await js("const t = `${await agent('q')}`;")).toContain("`agent()`");
	});

	test("Python calls in f-string expressions, after magic lines, in %time/%timeit arguments and in %%capture/%%timeit bodies are refused", async () => {
		expect(await py("x = f\"{agent('a')}\"")).toContain("`agent()`");
		expect(await py('!ls\nfiles = !ls\nout = %pwd\nagent("hi")')).toContain("`agent()`");
		expect(await py('!echo "unclosed (paren\nagent("p")')).toContain("`agent()`");
		expect(await py('%%capture out\nworkpool("task:low")')).toContain("`workpool()`");
		expect(await py('%time agent("x")')).toContain("`agent()`");
		expect(await py('def f():\n    r = %timeit workpool("task:low")\n    return r')).toContain("`workpool()`");
		expect(await py('%time print(1) or \\\n    agent("x")')).toContain("`agent()`");
		expect(await py('%%timeit\nagent("x")')).toContain("`agent()`");
	});

	test("cells are read the way the host transform reads them: comment preamble, no-magic passthrough, splitlines, blanks after %, joined continuations", async () => {
		expect(await py('% time agent("x")')).toContain("`agent()`");
		expect(await py('r = %  timeit workpool("task:low")')).toContain("`workpool()`");
		expect(await py('%time wor\\\nkpool("x")')).toContain("`workpool()`");
		expect(await py('%% capture out\nagent("x")')).toContain("`agent()`");
		expect(await py('%% writefile x.py\nworkpool("x")')).toBeNull();
		expect(await py("%time(agent('x'))")).toBeNull();
		expect(await py('%time agent("x")\r\nprint(1)\r\n')).toContain("`agent()`");
		expect(await py('%time ag\\\r\nent("x")\r\n')).toContain("`agent()`");
		expect(await py("print('a\fagent(1)')")).toBeNull();
		expect(await py("// then call workpool() on it\nprint(1)")).toBeNull();
		expect(await py("/* agent(x) */\n# note\nprint(1)")).toBeNull();
		expect(await py('// preamble\nworkpool("x")')).toContain("`workpool()`");
	});

	test("names in strings, comments, members, keyword arguments and cell-magic payloads do not refuse the cell", async () => {
		expect(await py('# agent(x)\ns = "workpool(1)"\nobj.agent(1)\nr = await tool.task({"tasks": [{"agent": "task:low"}]})')).toBeNull();
		expect(await py('s = """\n%load evil.py\nagent(1)\n"""')).toBeNull();
		expect(await py('%%writefile dispatch.py\nagent("x")')).toBeNull();
		expect(
			await js(
				'// agent(1)\nconst s = "workpool(2)";\nobj.agent(3);\nawait tool.fork_task({ tasks: [{ agent: "task:low", task: "t" }] });',
			),
		).toBeNull();
	});

	test("JS flow, task, fork_task, wait, judge, judgeBatch and completion cells run", async () => {
		expect(await js('const r = await tool.flow({ op: "status" });')).toBeNull();
		expect(
			await js("await judge(s, q);\nconst b = await judgeBatch(a, q);\nconst h = await completion('x');\nawait wait([h]);"),
		).toBeNull();
	});

	test("Python flow, judge, judge_batch and completion cells run, and a cell that also calls agent() is refused for agent() alone, word for word as in JavaScript", async () => {
		expect(await py('r = await tool.flow({"op": "status"})\nprint(r)')).toBeNull();
		expect(await py("h = completion('x')\nb = judge_batch(states, q)\nprint(await judge(s, q))")).toBeNull();
		const both = await py('h = agent("x")\nr = await tool.flow({"op": "status"})\nprint(await judge(s, q))');
		expect(both).toBe(await js('const h = await agent("x");'));
		expect(both).not.toContain("only compute");
		expect(both).not.toContain("JavaScript");
		expect(both).not.toContain("help://eval/judge");
	});

	test("Python calls are matched by the name Python resolves: NFKC spellings, comments and parentheses in the callee, any call count", async () => {
		expect(await py("print(ａgent('x').wait())")).toContain("`agent()`");
		expect(await py("p = ｗｏｒｋｐｏｏｌ('task:low')")).toContain("`workpool()`");
		expect(await py('x = [(agent  # status\n    )("x")]')).toContain("`agent()`");
		expect(await py('h = (agent)("x")\np = ((workpool))("task:low")')).toContain("`agent()` and `workpool()`");
		const many = Array.from({ length: 200 }, (_, i) => `f${i}(1)`).join("\n");
		expect(await py(`${many}\nh = agent("x")`)).toContain("`agent()`");
		expect(await py("a(gent)(1)\nobj.ａgent(1)\nmy_workpool(1)")).toBeNull();
	});

	test("Python cells without those calls run: @tool, tool bridges, wait, members and strings", async () => {
		expect(
			await py(
				'@tool\ndef double(n: int) -> int:\n    return n * 2\nr = await tool.task({"tasks": [{"agent": "task:low", "task": "t", "tools": ["double"]}]})\nf = await tool.fork_task({"tasks": [{"task": "t"}]})\nx = await tool.read({"path": "a"})\nwait([h])',
			),
		).toBeNull();
		expect(await py('obj.workpool(1)\ns = "agent(x)"\n# agent({})\nself.agent({})\nmyagent({})')).toBeNull();
	});

	test("other tools and malformed eval input are not inspected", async () => {
		expect(await inspectEval("bash", { language: "py", code: "agent('x')" }, none, "flow")).toBeNull();
		expect(await inspectEval("eval", { code: "agent('x')" }, none, "flow")).toBeNull();
	});
});

describe("eval guard: scripts included with %load", () => {
	test("a standalone %load cell is judged by the script it runs, in either language", async () => {
		const f = files({
			"dispatch.py": DISPATCH_PY,
			"pool.js": 'await workpool("task:low");',
			"status.js": "await tool.flow({ op: 'status' });",
		});
		expect(await py('%load "dispatch.py"', f.load)).toContain("`agent()`");
		expect(await js("%load pool.js", f.load)).toContain("`workpool()`");
		expect(await js("%load status.js", f.load)).toBeNull();
		expect(f.asked).toEqual([
			{ kind: "cell", file: "dispatch.py" },
			{ kind: "cell", file: "pool.js" },
			{ kind: "cell", file: "status.js" },
		]);
	});

	test("a Python script whose source calls tool.flow, judge, judge_batch or completion loads, and one calling agent() is refused", async () => {
		const f = files({
			"probe.py": 'async def probe():\n    return await tool.flow({"op": "status"})',
			"models.py": "def ask(s, q):\n    h = completion('x')\n    b = judge_batch(states, q)\n    return judge(s, q)",
			"mixed.py": '%load probe.py\nh = agent("x")',
		});
		expect(await py("%load probe.py", f.load)).toBeNull();
		expect(await py("%load models.py", f.load)).toBeNull();
		expect(await py("x = 1\n%load models.py\nprint(x)", f.load)).toBeNull();
		expect(await py("%load mixed.py", f.load)).toBe(await js('await agent("x");'));
	});

	test("an inline Python %load line is followed, also through nested scripts", async () => {
		const f = files({ "outer.py": "import os\n%load inner.py", "inner.py": DISPATCH_PY });
		expect(await py('x = 1\n% load "outer.py"\nprint(x)', f.load)).toContain("`agent()`");
		expect(f.asked).toEqual([
			{ kind: "line", file: "outer.py" },
			{ kind: "line", file: "inner.py" },
		]);
	});

	test("a %load cycle ends and an unreadable script lets the cell run", async () => {
		const f = files({ "a.py": "%load b.py", "b.py": "%load a.py" });
		expect(await py("%load a.py", f.load)).toBeNull();
		expect(await py("%load missing.py\nprint(1)", f.load)).toBeNull();
	});
});

function guardedSession(activeTools: readonly string[]) {
	const loading = loadExtension(registerEvalGuard);
	const ctx = stubExtensionContext({ cwd: "/repo" });
	return async (language: "js" | "py", code: string) => {
		const loaded = await loading;
		loaded.runtime.getActiveTools = () => [...activeTools];
		const verdict = await loaded.toolCall({ type: "tool_call", toolName: "eval", toolCallId: "eval-1", input: { language, code } }, ctx);
		if (verdict === undefined) return undefined;
		if (verdict.block !== true || verdict.reason === undefined) throw new Error("eval refusal must block with a reason");
		return { block: verdict.block, reason: verdict.reason };
	};
}

const MAIN = ["read", "bash", "eval", "task", "subagent_swarm", "swarm_message"];
const ORCHESTRATOR = ["read", "bash", "eval", "task", "fork_task", "flow"];

describe("eval guard: the refusal follows the session's delegation tools", () => {
	test("the main session's JavaScript agent() and workpool() cells are refused toward task and subagent_swarm, never an internal tool", async () => {
		const run = guardedSession(MAIN);
		for (const code of ['const h = await agent("review PR 670");', 'const p = await workpool("task:low", { name: "p" });']) {
			const verdict = await run("js", code);
			expect(verdict?.block).toBe(true);
			expect(verdict?.reason).toContain("`task` tool");
			expect(verdict?.reason).toContain("`subagent_swarm` tool");
			expect(verdict?.reason.split("\n").at(-1)).toBe("help://subagent_swarm/brief");
			expect(verdict?.reason).not.toMatch(/flow|fork_task|swarm mode/);
		}
	});

	test("the main session's Python agent() and workpool() cells get the JavaScript refusal word for word, and a tool.task() cell runs", async () => {
		const run = guardedSession(MAIN);
		expect((await run("py", 'h = agent("x")'))?.reason).toBe((await run("js", 'const h = await agent("x");'))?.reason);
		expect((await run("py", 'p = workpool("task:low")'))?.reason).toBe((await run("js", 'const p = await workpool("task:low");'))?.reason);
		expect(await run("py", 'r = await tool.task({"tasks": []})')).toBeUndefined();
		expect(await run("js", "const r = await tool.task({ tasks: [] });")).toBeUndefined();
	});

	test("in the orchestrator both languages send subagent calls to the flow tool with the same reason, word for word", async () => {
		const run = guardedSession(ORCHESTRATOR);
		const expected =
			"This eval cell was not run: it calls `agent()` and `workpool()` from the eval prelude. Subagents started from an eval cell are cancelled when the cell is interrupted. Start them through the flow tool instead:\nhelp://flow/file";
		expect((await run("js", 'const h = await agent("x");\nconst p = await workpool("task:low");'))?.reason).toBe(expected);
		expect((await run("py", 'h = agent("x")\np = workpool("task:low")'))?.reason).toBe(expected);
	});

	test("Python judge(), judge_batch(), completion() and tool.flow() cells run in every session", async () => {
		const code = "h = completion('x')\nb = judge_batch(states, q)\nprint(await judge(s, q))\nr = await tool.flow({'op': 'status'})";
		expect(await guardedSession(MAIN)("py", code)).toBeUndefined();
		expect(await guardedSession(ORCHESTRATOR)("py", code)).toBeUndefined();
		expect(await guardedSession(["read", "eval"])("py", code)).toBeUndefined();
	});

	test("a session with task alone is pointed at task alone", async () => {
		const verdict = await guardedSession(["read", "eval", "task"])("js", 'await agent("x");');
		expect(verdict?.reason).toContain("`task` tool");
		expect(verdict?.reason).not.toMatch(/subagent_swarm|flow/);
	});

	test("a session that cannot start subagents is refused without pointing at a tool it lacks, the same in both languages", async () => {
		const run = guardedSession(["read", "eval"]);
		const verdict = await run("js", 'await agent("x");');
		expect(verdict?.reason).toContain("This session has no tool that starts subagents.");
		expect(verdict?.reason).not.toContain("help://");
		expect((await run("py", 'agent("x")'))?.reason).toBe(verdict?.reason);
	});

	test("eval-guard keeps exporting normalizePython and pythonCallee from the shared helper", () => {
		expect(normalizePython("%load helper.py\n%time agent('x')")).toEqual({
			code: "\nagent('x')",
			loads: ["helper.py"],
		});
		expect(pythonCallee("(\uff43ompletion)")).toBe("completion");
	});
});
