---
name: omp-subagent-ng
description: Use for eval orchestration, from Python or JavaScript cells, of many small subagent sessions as a flow, whose deterministic hand-offs, checks and fan-out run without the main agent relaying between them.
---

# Flows of small subagent sessions in eval

A flow is a set of **boxes** wired to each other by name. An agent box starts one fresh subagent session per item and takes its structured `yield`; a command box runs one shell command per item. The flow decides what fires next from one append-only store, so the main agent neither dispatches each session nor relays results between them: it defines boxes, supplies outside values, runs the flow and is woken once, when the flow comes to rest or stops. What the flow cannot settle (an unanswered raise, a runtime exception) comes back to the main agent, which handles it the ordinary way and resumes.

## Load

A Python cell that is only this line:

```python
%load skill://omp-subagent-ng/flow.py
```

or a JavaScript cell that is only this line:

```js
%load skill://omp-subagent-ng/flow.js
```

Either defines `flow` for the kernel's life, with the same functions in both languages: you `await` the calls to the flow, and `flow.presets` and `flow.merge` return specs without calling anything. In Python the options are keyword arguments (`no_escape=`, `inputs=`), and boxes, specs and preset options are dicts with the same keys as in JavaScript (`noEscape`, `in`, `as`). The flow's state lives with the session, not in the kernel: after a kernel reset, load the helper again and the flow is unchanged.

## Define, supply, run

```python
import json
issue = json.loads(sh("gh issue view 12 --json title,body"))
await flow.define({
    "scout": {"agent": "flow:scout", "model": "task:mid", "brief": "Split this request.\n\n{{issue}}", "in": {"issue": "input.issue"}, "isolated": False,
        "out": {"type": "object", "required": ["slices"], "properties": {"slices": {"type": "array"}}}},
    "work": {"agent": "flow:worker", "model": "task:low", "brief": "Implement this slice of the request.\n\n{{slice}}\n\n{{issue}}",
        "in": {"slice": "scout.slices[]", "issue": "input.issue"}, "raises": ["question"], "isolated": True, "splits": 1, "limit": 1, "prepare": "bun install",
        "out": {"type": "object", "required": ["files"], "properties": {"files": {"type": "array", "items": {"type": "string"}}}}},
    "answer": {"agent": "flow:adjudicator", "model": "task:high", "brief": "Rule on what the worker raised.\n\n{{raise}}\n\n{{issue}}",
        "in": {"raise": "work!question", "issue": "input.issue"}, "isolated": False, "out": {"type": "object"}},
    "gate": {"command": "bun test", "in": {"work": "work[]"}, "checks": "work"},
})
await flow.supply("issue", issue)
await flow.run()
```

```js
const issue = JSON.parse(await sh`gh issue view 12 --json title,body`);
await flow.define({
  scout: { agent: "flow:scout", model: "task:mid", brief: "Split this request.\n\n{{issue}}", in: { issue: "input.issue" }, isolated: false,
    out: { type: "object", required: ["slices"], properties: { slices: { type: "array" } } } },
  work: { agent: "flow:worker", model: "task:low", brief: "Implement this slice of the request.\n\n{{slice}}\n\n{{issue}}",
    in: { slice: "scout.slices[]", issue: "input.issue" }, raises: ["question"], isolated: true, splits: 1, limit: 1, prepare: "bun install",
    out: { type: "object", required: ["files"], properties: { files: { type: "array", items: { type: "string" } } } } },
  answer: { agent: "flow:adjudicator", model: "task:high", brief: "Rule on what the worker raised.\n\n{{raise}}\n\n{{issue}}",
    in: { raise: "work!question", issue: "input.issue" }, isolated: false, out: { type: "object" } },
  gate: { command: "bun test", in: { work: "work[]" }, checks: "work" },
});
await flow.supply("issue", issue);
await flow.run();
```

`flow.execute({"boxes": boxes, "inputs": {"issue": issue}})` in Python, `flow.execute({ boxes, inputs: { issue } })` in JavaScript, does the same three steps in one call: every step is judged first, and when one is refused nothing is applied and the reason names the step.

Every call prints the store's verdict: the headline, what holds the flow back, the `next:` operations open now, and what changed; `noEscape: on` follows the headline while that mode is on. `run` returns at once; end the turn instead of waiting, and the flow's verdict arrives when it comes to rest or stops.

- `scout.slices[]` fans out: one `work` item per slice. When `scout` itself has many items, every item's slices fan out under its path (`work#2.0` from `scout#2`), and `scout.slices` is the array of every item's slices. A box may take several `[]` inputs; they pair by leaf path, an element at a shorter path pairing with every longer path that continues it (an unsplit slice with each part of a split item), and a path that only some of them reach is reported `unpaired` and keeps the flow from completing.
- `work!question` wires a raise: `answer` rules on it, and the raising item continues in a new session given the answer and its own handoff. A ruling box may instead send the worker back to probe with `done`; a product or scope question it cannot decide leaves the flow as an outward raise (such as `ask_user`) only when its schema offers one, and you answer it with `flow.answer`. An item's last allowed session is offered no raise at all.
- `gate` checks `work`. A command check reopens the item when its exit code is in `rejects` (`[1]` by default); an agent check yields `{"status": "reject", "feedback": "…"}`. Every checked item at that path reopens at once, in new sessions given their handoffs, the check's output or `feedback`, and the values the check was given that round. Any other non-zero exit, or a rejection from an item in its last allowed session, fails the item (`exit`, `bound_exceeded`); `bound_exceeded` stops the flow. Reopenings count towards each checked box's `bound`.
- `splits: 1` on `work` (which is `isolated`) lets a session that finds its slice too large ask you for a split: the request arrives as a message listing the parts, and the session stays blocked until you call `flow.agree("work#0")` or `flow.disagree("work#0", reason)`. After an agree each part becomes a `work` item of its own (`work#0.0`, `work#0.1`) whose first session is a fork of the splitting session, `gate` checks each leaf, and a box taking `work` gets every leaf's result. Nothing joins the parts.
- `noEscape` keeps everything inside the flow. `await flow.define(boxes, no_escape=True)` in Python, `await flow.define(boxes, { noEscape: true })` in JavaScript, refuses `run` until every input a box takes is supplied, offers only raise types some box answers, approves a valid split request without asking you, and fires `session`, `timeout`, `protocol` and `schema` failures once more when the box's `handle` does not name them. `false` (`False` in Python) lifts it; leaving it out keeps it as it is.
- Boxes are plain data: `define` one box again to change it, `null` (`None` in Python) drops it. Results produced under an earlier definition, agent prompt or model setting are reported stale until kept or retracted.
- `flow.tell(keys, note, closure)` passes what ordinary code returns to sessions as a message, before or during their run. Wrap the code in a closure (a function or `lambda` in Python, sync or async) and say in `note` what it returns and why the session gets it; the closure runs in the cell. A key is an item or a box (every item of it with a session running or still to run): a running session gets the message at once, an item without one when its next session starts. It is a one-time message, not an input: nothing is recomputed, and later sessions of the item do not get it again.

  ```python
  await flow.tell("work", "Tests failing on CI for this branch; fix the ones in your slice.", lambda:
      [line for line in sh("gh run view 42 --log-failed").splitlines() if "FAIL" in line])
  ```

  ```js
  await flow.tell("work", "Tests failing on CI for this branch; fix the ones in your slice.", async () =>
    (await sh`gh run view 42 --log-failed`).split("\n").filter((line) => line.includes("FAIL")));
  ```

The fields, references, checks, sessions and exceptions are in `help://flow/boxes`; stopping, resuming, stale values, raises, messages and split requests in `help://flow/lifecycle`; the eval helper in `help://flow/eval`.

## Presets and your own templates

`flow.use(spec, opts)` defines a spec and supplies its inputs; `flow.execute(spec, opts)` also runs it, in one call. In Python they are `flow.use(spec, no_escape=None, inputs=None)` and `flow.execute(spec, no_escape=None, inputs=None)`. A spec is `{ boxes, inputs?, noEscape? }` or a plain boxes map; `no_escape` (`opts.noEscape`) overrides the spec's, and the spec's inputs are supplied first, then `inputs` (`opts.inputs`). Presets return such specs and call nothing:

```python
await flow.use(flow.presets.swarm(
    {"model": "task:low", "request": "input.issue", "inputs": {"issue": issue}, "gate": {"command": "bun test"}},
    {"name": "api", "brief": "Build the API for {{issue}}", "in": {"issue": "input.issue"}},
    {"name": "docs", "brief": "Document {{issue}}", "in": {"issue": "input.issue"}},
))
```

```js
await flow.use(flow.presets.swarm(
  { model: "task:low", request: "input.issue", inputs: { issue }, gate: { command: "bun test" } },
  { name: "api", brief: "Build the API for {{issue}}", in: { issue: "input.issue" } },
  { name: "docs", brief: "Document {{issue}}", in: { issue: "input.issue" } },
));
```

`swarm` gives each named worker a `flow:worker` box, a `<name>_ruling` `flow:adjudicator` box wired to its `question`, an optional `gate` checking every worker, and an optional `reduce` taking every worker whole.

```python
await flow.use(flow.presets.loop(
    {"over": "input.items[]", "model": "task:low", "rounds": 2, "inputs": {"items": items},
        "check": {"agent": "flow:guardian", "model": "task:low", "brief": "Judge {{red}} against {{blue}}", "out": {"type": "object"}}},
    {"name": "red", "brief": "Attack {{item}}"},
    {"name": "blue", "brief": "Defend {{item}}"},
))
```

```js
await flow.use(flow.presets.loop(
  { over: "input.items[]", model: "task:low", rounds: 2, inputs: { items },
    check: { agent: "flow:guardian", model: "task:low", brief: "Judge {{red}} against {{blue}}", out: { type: "object" } } },
  { name: "red", brief: "Attack {{item}}" },
  { name: "blue", brief: "Defend {{item}}" },
));
```

`loop` fans every named agent over `over` (the input is `as`, `"item"` by default), pairs them by path in `check`, checks all of them at once, and reopens them together for up to `rounds` sessions.

A template of your own is a function that returns the same plain JSON spec. In Python, define it in a cell or in a script you `%load`; in JavaScript, export it from a module and `await import()` it, or put it on `globalThis` in a script without `export` and `%load` that script. Then combine it with any other spec with `flow.merge`:

```python
def review():
    return {"review": {"agent": "flow:guardian", "brief": "Review {{red}}", "in": {"red": "red"}, "out": {"type": "object"}}}

red = flow.presets.loop({"over": "input.items[]", "check": {"command": "test -n {{red}}"}}, {"name": "red", "brief": "Attack {{item}}"})
await flow.use(flow.merge(red, review()))
```

```js
const { review } = await import("./review.js");
const red = flow.presets.loop({ over: "input.items[]", check: { command: "test -n {{red}}" } }, { name: "red", brief: "Attack {{item}}" });
await flow.use(flow.merge(red, review()));
```

`flow.merge(...specs)` (`flow.merge(*specs)` in Python) takes specs or plain boxes maps and returns one spec with all their boxes, inputs and `noEscape`. It throws (`ValueError` in Python) when two specs define a box of the same name (two presets' default `gate`, for example: give one of them another `name`), give one input different values, or set `noEscape` both ways.

## Roles

| Agent | Role |
|---|---|
| `flow:scout` | Read-only split of one request into slices, open points and check gaps. |
| `flow:worker` | Implements one slice; raises what the assignment leaves open. |
| `flow:adjudicator` | Read-only rulings on raised or open points; never implements. |
| `flow:guardian` | Read-only judgment, once at the end, of whether the result is what was asked. |
| `flow:verifier` | Carries out one acceptance step as written; never repairs. |

None of them has a model of its own: `model` names the tier whose model setting the sessions use. Rules of the project go into the `brief`.
