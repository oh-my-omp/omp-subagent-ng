# Orchestrating with the kernel

Write the orchestration as a TypeScript file under `/tmp`, outside the repository, and run it from an `eval` cell (`language: "js"`, `timeout: 1800`):

```js
return await (await import("<this directory>/run.ts")).default(tool, "/tmp/my-orchestration.ts");
```

The file is type checked first. When the check fails, nothing runs and the cell throws the compiler's errors. What the file's function returns is the cell's result.

A snapshot is a handle to one state of the work. A theorem is a handle that only the kernel can issue. Each has its own type, and a call that can end differently returns a union: `typeof x === "string"` tells a theorem from any other outcome, which carries `kind` and `evidence`.

`Fault` is the one outcome for a script or subagent that did not run properly, whichever call ran it. It says nothing about the snapshot: read its `evidence` and repair what broke.

| Call | Returns |
|---|---|
| `capture()` | the snapshot of this session at its current entry; within one cell it is always the same one |
| `act(prompt, snapshot)` | `{ kind: "Advanced", snapshot, reply }`: a new snapshot made by a fresh subagent working from `snapshot` in its own worktree, and what that subagent said at the end; or `Fault`. The subagent knows only `prompt`. |
| `eval(prompt, { read: snapshot })` | text from a fresh read-only subagent, or `Fault` |
| `checkExt(checker, snapshot)` | a theorem that the checker passed there, `CheckFailed`, or `Fault` |
| `refuteExt(checker, snapshot)` | a theorem that the checker failed there, `CheckPassed`, or `Fault` |
| `regressedExt(start, red, green)` | a theorem that the checker failed after `start` and passed later |
| `judge(snapshot, claim)` | a theorem that a model judged the text claim true, `Unjudged`, or `Fault` |
| `extEvidence(theorem)` | what the checks behind the theorem printed |
| `goalConcl(theorem)` | the goal and the theorems that discharged it |
| `land(snapshot)` | copies the snapshot's changes into the checkout. It fails when the checkout does not end up equal to the snapshot, so theorems about the snapshot hold for the checkout and need no second check. |

`checkExt` and `refuteExt` take only a snapshot no `act` has gone on from, and of the snapshots made by `capture()` only the latest one.

A checker is source text the kernel runs in a throwaway copy of the snapshot, which is its working directory. Use relative paths: neither the checkout nor other snapshots can be read. Use a command that exists, `bash("make test")`, or write one on the spot: `bun(source)` runs TypeScript, such as `import { slugify } from "./src/slug.js"`. It passes when it ends normally and fails when it calls the global `fail(reason)`; any other error is a `Fault`.

## Levels

You decide what a result has to satisfy, and you alone answer for it: a requirement you leave out is not checked, and nothing points that out. A level is a list of requirements:

- `passes(checker)`: a checker passes;
- `claim(text)`: a model judges the text true. Use it where no program can decide;
- the `atom` of `redThenGreen(start, checker, writeTestPrompt)`, which lets a subagent write a test and shows that `checker` fails on it. The result has `kind: "red"` with `tested`, `atom` and `prove`, `kind: "notRed"` with `why`, or `kind: "Fault"`;
- `hole(text)`: a requirement you have no checker for yet. `level.fill(text, requirement)` replaces it; a level with a hole does not compile where a finished one is needed.

`reach(start, level, step, { tries, known })` opens the level as a goal, calls `step(snapshot, failures, attempt)` for the next snapshot, runs every checker itself, and repeats with the evidence of what failed. Its result has `kind: "reached"` with `theorem`, `kind: "unmet"` with `failures`, or, at once, `kind: "Fault"` with `evidence` when a checker did not run properly; each also carries the last `snapshot` and `reply`. `known(snapshot)` supplies theorems made elsewhere.

```ts
import type { Lcf } from "../lcf.ts";

export default async function ({ capture, act, reach, redThenGreen, level, passes, claim, hole, bash, bun, land }: Lcf) {
	const start = await capture();
	const suite = bash("npm test");
	const red = await redThenGreen(start, suite, "Add test/slug.test.js. It checks that slugify removes accents. Change nothing else.");
	if (red.kind !== "red") return red;
	const wanted = level(
		passes(suite),
		red.atom,
		claim("the message for an empty title tells the user what to do"),
		hole("no double dashes"),
	).fill(
		"no double dashes",
		passes(bun(`
import { slugify } from "./src/slug.js";
for (const text of ["a  b", "a -- b", "--"]) if (slugify(text).includes("--")) fail(text);
`)),
	);
	const done = await reach(
		start,
		wanted,
		(from, failures) => act(`Fix slugify in src/slug.js so that npm test passes. ${failures.map((f) => f.evidence).join("\n")}`, from === start ? red.tested : from),
		{ known: red.prove },
	);
	if (done.kind !== "reached") return done;
	return { theorem: done.theorem, landed: await land(done.snapshot) };
}
```

The names and requirements above belong to another project; write your own.
