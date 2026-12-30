import { registerToolTopics, type ToolTopicDoc, toDocTopics } from "../../omomp-shared/internal-url.ts";

export const DESCRIPTION = `Runs a TypeScript function that calls subagents and shell commands like ordinary functions.

Topics — read the one a call needs before making it:
- \`help://flow/file\` — before writing or changing a flow file
- \`help://flow/agents\` — before choosing an agent, its model or its \`prepare\` command, or when a call failed
- \`help://flow/running\` — before \`continue\` or \`stop\`, or after a flow threw, was stopped or was cut off by the end of OMP`;

const FILE = `# Writing a flow file

A flow file is TypeScript that defines \`function flow(goal)\`. Pass it to the \`flow\` tool as \`path\`, or its text as \`code\`. \`goal\` is the text, list or object given to \`start\`, and \`null\` when none was given. Two functions are given to the file:

| Function | What it does |
|---|---|
| \`agent(role, task, options)\` | Returns a function. Each call of that function runs one fresh subagent of the kind \`role\` on \`task\` and returns what it yields: its result, or \`{ error: string }\` when it failed. |
| \`sh(command)\` | Runs one POSIX command line in the session's working directory and returns its output without trailing whitespace. A command that exits non-zero throws an error that holds the output. |

Everything else is ordinary code: \`if\`, loops, recursion, \`try\`/\`catch\`, functions of your own. Calls return their results directly, so \`flow\` is written without \`async\` and \`await\`.

\`\`\`ts
type Slice = { goal: string; tests: string };

const scout = agent<(request: string) => Slice[]>("flow:scout", "Split this request into slices that can be built independently, each with the test file that checks it.", { model: "@task-low" });
const build = agent<(slice: Slice, failure?: string) => string[]>("flow:worker", "Implement this slice. \`failure\`, when present, is the output of the check your last attempt failed. Return the files you changed.", { model: "@task-low", prepare: "bun install" });

function checked(slice: Slice, tries: number, failure?: string): string[] | { error: string } {
  const files = build(slice, failure);
  if ("error" in files) return files;
  try {
    sh("bun test " + slice.tests);
    return files;
  } catch (error) {
    return tries === 1 ? { error: error.message } : checked(slice, tries - 1, error.message);
  }
}

function flow(goal: string) {
  const slices = scout(goal);
  if ("error" in slices) throw new Error(slices.error);
  const done = slices.map((slice) => checked(slice, 3));
  sh("bun run check");
  return done;
}
\`\`\`

## Failures

A call of an agent whose type returns \`T\` returns \`T | { error: string }\`. The error is what the subagent gave as its reason, or what the flow found itself, such as changes that could not be merged (see \`help://flow/agents\`). Check every result before using it: \`if ("error" in done)\` for an object or a list, \`if (typeof done !== "string")\` for a text.

A failed \`sh\` throws, and \`try\`/\`catch\` handles it. An error nobody catches ends the flow. End it yourself with \`throw new Error(done.error)\` when it cannot go on.

## Types

Objects have a type. Write it with a \`type\` statement in the flow file and name it where the object goes in or comes back:

- \`function flow(goal: Goal)\` for an object given to \`start\`;
- \`agent<(slice: Slice, failure?: string) => Report>(role, task, options)\` for what a subagent takes and returns.

The flow turns these types into JSON Schemas. The subagent reads each input under its name, with its schema and its value, and yields the result type itself or an error. A goal or an input that does not have its type is refused.

Text, numbers, booleans and lists of them need no type: \`agent(role, task)\` takes and returns them, and refuses objects.

A type is made of \`string\`, \`number\`, \`boolean\`, \`null\`, literals such as \`"low" | "high"\`, lists, objects with optional fields, \`Record<string, T>\`, unions, and other types of the file. Generic types, types that contain themselves, \`interface\` and imported types are refused. A result is not \`null\` and has no field \`error\` or free field names (\`Record\`) at its top, so that a failure is never mistaken for it. Only these types are read; the rest of the file is not type checked.

## Parallel work

\`map\` on an array is the only parallelism: its elements run at the same time, and a \`map\` inside a \`map\` does too. Calls written one after another run one after another; a \`for\` loop is sequential. Unrelated calls run together as \`[() => a(x), () => b(y)].map((run) => run())\`.

A failed agent is one \`{ error }\` among the results. When an element throws, all other elements still finish, and then the \`map\` throws the first error.

## What the function must respect

The whole function runs again from its start each time a call finishes. Finished calls return their stored results at once, so nothing is done twice, but the function's own code repeats:

- It gives the same calls on every run. Take the time, random values and file contents through \`sh\`, which stores its output, and write no files outside a call.
- A \`catch\` handles the error or throws it on. \`finally\` runs on every run.
- A call is recognised by its place in the \`map\`s around it, its role, task, options, types and inputs, and how many equal calls came before it there.
- A loop that repeats until something succeeds needs its own limit.
- "Take whichever finishes first" cannot be written: a \`map\` always waits for all elements.

Code outside \`flow\` runs once, when the file loads. It may \`await import("node:path")\` or define helpers; it cannot call agents or \`sh\`. \`import\` statements are not available.

## Growing a flow

Write the first steps, start the flow and read what it returned. Then extend the file and pass it with \`continue\`: calls you left as they were keep their results, and only the new ones run.

## Checks

A subagent's own statement that its work is right proves nothing. Let \`sh\` run the test, build or comparison that decides it, and branch on that. Subagents that change files hand their changes to the checkout when they finish; under a \`map\`, other elements' changes may arrive while a command runs, so run checks of the whole checkout after the \`map\`.`;

const AGENTS = `# Agents of a flow

\`agent<(input: Input) => Result>(role, task, options)\` takes any subagent of this installation as \`role\`. The plugin ships one per part a flow usually needs:

| Role | Use |
|---|---|
| \`flow:scout\` | Read-only. Splits a request into slices. |
| \`flow:worker\` | Implements one slice. Fails with a question when the assignment leaves something open. |
| \`flow:adjudicator\` | Read-only. Rules on an open question. |
| \`flow:guardian\` | Read-only. Judges whether what was built is what was asked. |
| \`flow:verifier\` | Read-only. Carries out one acceptance step and reports what it observed; never repairs. |

| Option | Meaning |
|---|---|
| \`model\` | Only models listed in \`task.perCallModelAllow\` run; a call left with none is refused. A configured \`@<role>\` from \`modelRoles\` (such as \`"@task-low"\` or \`"@task-mid"\`) or the name of an agent whose model setting it uses (such as \`"task:low"\`). Never pass \`"@task:low"\` (colon form): OMP parses \`:low\` as a thinking suffix on built-in \`@task\`. The \`flow:\` roles have no model of their own and need \`model\`. |
| \`prepare\` | A command run in the subagent's workspace before its first turn, such as \`"bun install"\`. When it fails, the call fails. |

Every call is a new subagent that knows only its task and inputs. Put into them everything it needs: project rules, the request behind a slice, the output of a failed check.

## Workspaces

In a git repository where isolation is enabled, a subagent that can change files gets its own worktree, made from the checkout, and its changes are merged into the checkout when it finishes. Read-only subagents work in the checkout itself. A worktree has no ignored files, such as installed dependencies: name what is needed in \`prepare\`.

## Failed calls

A call returns \`{ error }\`, a text that says why, when:

- the subagent gave up or asked a question it cannot decide: the error is its own text;
- the subagent ended without a result, or its \`prepare\` command failed;
- its changes could not be merged into the checkout: the error names the branch that holds them, or quotes OMP;
- an input does not have its declared type;
- the subagent was cancelled on its own while the flow went on;
- \`task.isolation.apply\` is off and the agent needs a worktree, since its changes would never reach the checkout;
- there is no such agent, \`model\` uses a colon-colliding \`@task:low\` form, or neither it nor \`model\` resolves to a configured model role/setting.

Calling an agent wrongly throws instead: an object without a type, a missing input, or one too many.

To have questions decided inside the flow, hand the error on:

\`\`\`ts
type Slice = { goal: string; tests: string };

const build = agent<(slice: Slice, ruling?: string) => string[]>("flow:worker", "Implement this slice. \`ruling\`, when present, decides what the slice leaves open. Return the files you changed.", { model: "@task-low" });
const rule = agent<(slice: Slice, question: string) => string>("flow:adjudicator", "Decide the question a worker raised about this slice. Return a complete instruction for the worker.", { model: "@task-high" });

function settled(slice: Slice): string[] | { error: string } {
  const files = build(slice);
  if (!("error" in files)) return files;
  const ruling = rule(slice, files.error);
  return typeof ruling === "string" ? build(slice, ruling) : ruling;
}
\`\`\``;

const RUNNING = `# Starting, stopping and continuing a flow

| \`op\` | Effect |
|---|---|
| \`start\` | Runs \`path\` or \`code\` in the background, calling \`flow\` with \`goal\`. Returns at once; the result is delivered to you when the flow finishes or throws. A session runs one flow at a time and needs the \`eval\` tool, whose JavaScript kernel runs the file. A new \`start\` replaces the flow before it, which can then not be continued. |
| \`continue\` | Goes on with the flow after it was stopped or threw. With \`path\` or \`code\` it goes on with that file; this also extends a flow that has finished. |
| \`stop\` | Stops the flow and cancels the subagents and commands still running. Returns the report; nothing is delivered later. |
| \`status\` | Lists every call with its subagent and a short form of its result. |

Each flow has a directory with the session's files, named in every report: \`flow.ts\` is its file and \`log.jsonl\` holds every call and full result.

## What continuing keeps

Results of finished calls are kept and never computed again as long as the call stays the same (see \`help://flow/file\`). Calls that were cut off run again from the beginning, with a new subagent; nothing of the cut-off one is carried over.

This holds for commands too: a finished \`sh\` does not run again, even when the checkout has changed since. To check the checkout as it is now, \`start\` a new flow.

After the flow threw because a command failed, \`continue\` runs that command again. After it threw for any other reason, such as \`throw new Error(done.error)\`, every failed call runs again, agents and commands. Failures of a flow that returned stay as they are. When running a call again would fail the same way, edit the file first.

## The cost limit

Before each round of \`agent()\` calls starts, the flow estimates what the calls of this run add up to: their input, plus an amount that grows with the complexity of the assignment and the reasoning effort. When a round would take the run over the limit (setting \`preflight.budget\`), none of its calls start: calls already running finish and keep their results, and the flow throws, saying how many calls it let through and what the refused ones would cost. Edit the file so that it makes fewer calls, then \`continue\`; a \`continue\` counts from zero, and finished calls are not counted again. \`sh\` is not counted.

## After OMP ended

A flow survives the end of OMP and of the JavaScript kernel. When the kernel ends, the flow loads its file again and goes on. When OMP ends:

- when you are woken after \`omp --resume\`, the flow is stopped and says what was cut off. Call \`continue\` only when you are asked to go on;
- after \`omp --restore\` it goes on at once.`;

const FLOW_TOPICS: readonly ToolTopicDoc[] = [
	{ tool: "flow", topic: "file", title: "Writing a flow file", when: "before writing or changing a flow file", body: FILE },
	{
		tool: "flow",
		topic: "agents",
		title: "Agents of a flow",
		when: "before choosing an agent, its model or its `prepare` command, or when a call failed",
		body: AGENTS,
	},
	{
		tool: "flow",
		topic: "running",
		title: "Starting, stopping and continuing a flow",
		when: "before `continue` or `stop`, or after a flow threw, was stopped or was cut off by the end of OMP",
		body: RUNNING,
	},
];

export const flowTopics: () => Readonly<Record<string, string>> = toDocTopics(FLOW_TOPICS);

export function registerFlowTopics(): void {
	registerToolTopics("omp-subagent-ng/flow", FLOW_TOPICS);
}
