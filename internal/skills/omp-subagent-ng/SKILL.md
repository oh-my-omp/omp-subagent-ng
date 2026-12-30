---
name: omp-subagent-ng
hide: true
description: Use for orchestrating many small subagent sessions with the `flow` tool — a TypeScript function that calls subagents and shell commands like ordinary functions — for fan-out over a list, checks with rework, and chains of subagents that run without anyone relaying between them.
---

# Flows of small subagent sessions

A flow is a TypeScript file that defines `function flow(goal)`. Inside it, `agent(role, task, options)` gives you a function whose every call runs one fresh subagent and returns its result, and `sh(command)` runs a shell command and returns its output. Loops, conditions and functions of your own connect them. The flow runs in the background, and you get one report when it ends.

## When to write one

Write a flow when code can decide what happens next:

- the same work is done for every element of a list;
- the result of one subagent is the input of the next;
- a command decides whether work is accepted or done again.

Use `task` directly for one or a few subagents, for work you want to talk about with the subagent, and as long as you have to read each result yourself to know the next step. Such a probe often shows what the flow should do.

Read `help://flow/file` before you write a flow file. It holds the rules the function must respect.

## Fan-out with a check and limited rework

One subagent splits the request. Each slice is built and tested on its own, at most three times. The whole checkout is checked once, after the `map`.

```ts
type Slice = { goal: string; files: string[]; test: string };
type Built = { files: string[]; left: string };

const scout = agent<(request: string) => Slice[]>("flow:scout", "Split this request into slices that can be built independently. `files` are the files a slice changes, `test` is the test file that checks it.", { model: "task:mid" });
const build = agent<(slice: Slice, failure?: string) => Built>("flow:worker", "Implement this slice. `failure`, when present, is the output of the test that the work done so far does not pass. Return the files you changed and, in `left`, work you found that the slice does not name.", { model: "task:low", prepare: "bun install" });

function checked(slice: Slice, tries: number, failure?: string) {
  const built = build(slice, failure);
  if ("error" in built) return built;
  try {
    sh(`bun test ${slice.test}`);
    return built;
  } catch (error) {
    if (tries === 1) return { error: error.message };
    return checked(slice, tries - 1, error.message);
  }
}

function flow(request: string) {
  const slices = scout(request);
  if ("error" in slices) throw new Error(slices.error);
  const built = slices.map((slice) => checked(slice, 3));
  const failed = built.filter((result) => "error" in result);
  if (failed.length > 0) throw new Error(failed.map((result) => result.error).join("\n\n"));
  sh("bun run check && bun test");
  return built;
}
```

Start it with the request as the goal:

```json
{ "op": "start", "path": "/tmp/slices.flow.ts", "goal": "Add a --json option to every list command." }
```

An agent call that fails returns `{ error }`, so the flow looks at each result before it uses it. A command that exits non-zero throws, so `try` and `catch` stand only around `sh`. The last command stands outside any `try`: when it fails, the flow ends with its output, and you decide what to do.

## A question settled by an adjudicator

A worker does not guess what its assignment leaves open. It gives up, and `error` holds its question. The flow passes the question to an adjudicator and starts a new worker with the ruling, at most twice for each slice.

```ts
type Slice = { goal: string; files: string[] };
type Goal = { request: string; slices: Slice[] };
type Built = { files: string[] };

const build = agent<(request: string, slice: Slice, rulings: string[]) => Built>("flow:worker", "Implement this slice of the request. `rulings` decide what the request leaves open. Return the files you changed.", { model: "task:low", prepare: "bun install" });
const rule = agent<(request: string, slice: Slice, question: string) => string>("flow:adjudicator", "Decide the question a worker asked about this slice of the request. Return one complete instruction for the worker.", { model: "task:mid" });

function settled(request: string, slice: Slice, rulings: string[], left: number) {
  const built = build(request, slice, rulings);
  if (!("error" in built) || left === 0) return built;
  const ruling = rule(request, slice, built.error);
  if (typeof ruling !== "string") return ruling;
  return settled(request, slice, [...rulings, ruling], left - 1);
}

function flow(goal: Goal) {
  const built = goal.slices.map((slice) => settled(goal.request, slice, [], 2));
  if (built.some((result) => "error" in result)) return built;
  sh("bun run check && bun test");
  return built;
}
```

The goal is an object here, so the file declares its type:

```json
{ "op": "start", "path": "/tmp/settled.flow.ts", "goal": { "request": "…", "slices": [{ "goal": "…", "files": ["src/list.ts"] }] } }
```

`error` also holds other failures, such as a `prepare` command that failed. The adjudicator then returns an `error` of its own, and so it does when only you or the user can answer the question. The flow returns that `error` in the slice's place and does not run the last command.

Give the answer to that one slice in the file, for example with `goal.slices.map((slice, index) => settled(goal.request, slice, index === 1 ? ["…"] : [], 2))`, and `continue`. Only the calls of that slice changed, so only they run, and then the last command.

This works because the flow returned. A flow that returns keeps its failed calls as they are. A flow that ends with `throw new Error(…)` has all its failed calls run again with `continue`, also those it had already dealt with. Throw when the same calls should be tried again, as in the first example; return when the file has to change first.

## Growing a flow with `continue`

You need not know the whole flow at the start. Write the first step, start it, and read what it returned:

```ts
type Use = { file: string; change: string };

const inspect = agent<(name: string, file: string) => Use[]>("task:readonly", "Find the uses of the function `name` in `file`. Return one entry for each, with the change it needs when the function takes an options object.", { model: "task:low" });

function flow(name: string) {
  const files = sh(`git grep -l ${name} -- src`).split("\n");
  return files.map((file) => ({ file, uses: inspect(name, file) }));
}
```

```json
{ "op": "start", "path": "/tmp/migrate.flow.ts", "goal": "listItems" }
```

Then extend the file. The first step stays as it is, and the new steps come after it:

```ts
type Use = { file: string; change: string };
type Changed = { summary: string };

const inspect = agent<(name: string, file: string) => Use[]>("task:readonly", "Find the uses of the function `name` in `file`. Return one entry for each, with the change it needs when the function takes an options object.", { model: "task:low" });
const migrate = agent<(file: string, uses: Use[]) => Changed>("flow:worker", "Make these changes in `file` and nowhere else. Return one sentence on what you changed.", { model: "task:low", prepare: "bun install" });

function flow(name: string) {
  const files = sh(`git grep -l ${name} -- src`).split("\n");
  const found = files.map((file) => ({ file, uses: inspect(name, file) }));
  const changed = found.map(({ file, uses }) => {
    if ("error" in uses) return uses;
    return uses.length === 0 ? { summary: `${file} needs no change` } : migrate(file, uses);
  });
  const failed = changed.filter((result) => "error" in result);
  if (failed.length > 0) throw new Error(failed.map((result) => result.error).join("\n\n"));
  sh("bun run check && bun test");
  return changed;
}
```

```json
{ "op": "continue", "path": "/tmp/migrate.flow.ts" }
```

No file is inspected a second time: the calls of the first step did not change, so their results are still there. The list of files is stored too, although the workers have changed the files since.

## What to put into a call

- A subagent knows only its task and its inputs. Give it the request behind a slice, the rules of the project and the output of a failed check.
- Ask for the data the next step needs, and declare its `type`. An object read with `JSON.parse(sh("gh issue view 12 --json title,body"))` also needs a type before you pass it to an agent.
- What a subagent says about its own work proves nothing. Let `sh` run the check that decides.
- A command that passed does not run again with `continue`. To check a checkout that has changed since, start a new flow.

## Where to read more

| Topic | Read it |
|---|---|
| `help://flow/file` | before you write or change a flow file: types, parallel work, rules of the function |
| `help://flow/agents` | before you choose a role, a model or a `prepare` command, or when a call failed |
| `help://flow/running` | before `continue` or `stop`, or after a flow threw, was stopped or was cut off |
