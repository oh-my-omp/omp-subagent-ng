# Changelog

## [Unreleased]

## [0.18.1] - 2027-01-02

### Changed

- Changed the `swarm:orchestrator` prompt so that its main job is to treat agents as programs: understand the task, split deterministic code from agent work, and compose both in a `flow`; `fork_task`, interactive `task` and live messaging are used where one typed program cannot express the work

## [0.18.0] - 2027-01-02

### Added

- Added a report when a project allowlist shares no admitted model with the machine's allowlist
- A `task.perCallModelAllow` entry may end in an effort, such as `anthropic/claude-haiku-5-5:high`: inside a swarm the model then runs only at that effort. A spawn, request, `completion()` or plugin model call at any other effort is refused, naming the effort and the setting; nothing is switched to the listed effort. Entries without an effort still allow every effort.

### Changed

- Changed side turns to use a lower effort on models that support effort configuration
- Changed role model resolution to use medium effort when resolving roles for asks

### Fixed

- An entry of `task.perCallModelAllow` whose provider is signed out or disabled no longer keeps the whole plugin inactive. It is ignored while another entry is available, and becomes usable once its provider is signed in.

## [0.17.0] - 2026-12-31

### Breaking Changes

- The plugin now stays inactive until omp is configured with a valid subagent model allowlist on this machine: `task.perCallModel` must be `on` and `task.perCallModelAllow` a non-empty list of exact `provider/model-id` entries that omp knows, that are available now, and that this machine's `modelRoles` or the main session's own model grants. One bad entry invalidates the whole list; without a valid list omp shows one error naming every problem, and the plugin adds nothing to the session — no tools, commands, interception or injected context — until omp is restarted with a fixed configuration.
- Removed the `delegation` setting with its `direct` mode, and the `delegation-guard` extension. The main session always keeps omp's native `task`, and direct calls to it are not intercepted; the plugin gives the main session only `subagent_swarm` and `swarm_message`.
- `fork_task`, `flow` and `subagent_usage` are no longer offered to the main session; they exist only inside a swarm (the `swarm:orchestrator` and its descendants). `/subagent-usage` stays in the main session as the consent switch, but `on` no longer activates the tool in an orchestrator that is already running — the next orchestrator gets it.
- Removed the shipped `reviewer` definition. omp's own defaults (`task`, `scout`, `sonic`, `security-reviewer`, `reviewer`) are neither disabled nor replaced; use the host's `reviewer` as it is.

### Changed

- Updated the shared copies of `compact-handoff.ts`, `request-head.ts`, `user-intent.ts` to oh-my-omp/shared@756efe6.
- Inside a swarm, every subagent, the orchestrator itself and every model call the plugin makes (dispatch and completion judging, `user-intent`, knowledge-base harvests, compaction progress questions, and `completion()` from a swarm `eval` cell, fallback chain included) now run only on models in `task.perCallModelAllow`: an agent left with no listed model is refused naming the setting to change, and a swarm session switched to an unlisted model — by a retry or auth fallback or by hand — sends no request. The main session's own model and the children of its native `task` are not restricted.
- The dispatch gates now run only inside a swarm: `task-split-check` (including its strict `schemaMode` rewrite and the `task:low` runtime-E2E refusal), the gates `fork_task` shares with it, and `isolation-nudge`. The main session's direct `task` calls are not judged, rewritten or gated.
- While the plugin is active, two limits still apply to the main session's `eval` cells: `agent()`/`workpool()` are refused, pointing to the `task` and `subagent_swarm` tools the main session has, and `tool.task`, `tool.subagent_swarm` and `completion()` count against `preflight.budget`. While the plugin is inactive, neither limit applies.
- `flow` exists only inside a swarm, and a flow an omp restart cut off is reopened — stopped after `omp --resume`, continued at once after `omp --restore` — only in the orchestrator's session.
- The agent definitions and the `omp-subagent-ng` skill moved to `internal/agents/` and `internal/skills/`. They are attached to a session only while the allowlist is valid, so omp does not see them while the plugin is inactive; the skill is offered to the orchestrator and is not listed in the main session's prompt.
- The orchestrator knowledge base runs only inside a swarm, with only the orchestrator session as its scheduler; its harvest model calls run only on listed models.
- When `task.maxRecursionDepth` leaves no room for an orchestrator's own subagents, the main session is no longer offered the swarm tools at all: one warning names the setting, and native `task` is untouched.

### Fixed

- On omp 19.8.15 and later, a session that also runs omp-config is again told about a changed system prompt or tool list in one reminder instead of several that contradict each other ([oh-my-omp/omp-config#719](https://github.com/oh-my-omp/omp-config/issues/719)).

## [0.16.0] - 2026-12-30

### Added

- Added support for the `agy` agent of omp-antigravity-bridge in `fork_task`; it is refused when the `@omp-antigravity-bridge` role is not bound to an `antigravity/…` model.

### Changed

- Updated the shared copy of `host-stub.ts` to oh-my-omp/shared@c96d107.

## [0.15.0] - 2026-12-29

### Added

- Added a cost limit for calls made from code: in one `eval` cell, `tool.task`, `tool.fork_task`, `tool.subagent_swarm` and `completion()` calls that would take the estimated total over the limit throw before they run, and a `flow` does not start a round of `agent()` calls that would. The estimate counts the input plus an amount set by judged complexity and reasoning effort; model prices play no part. The cell or flow runs once, and calls let through before the limit are not affected.
- Added the `preflight.budget` setting, the limit in estimated tokens (default 1,000,000).
- Added an error notification, log entry and model reminder for an omp version that no longer loads the cost check into `eval` cells, where `completion()` calls would otherwise go unlimited without notice.

## [0.14.0] - 2026-12-26

### Added

- Added an `eval` `completion()` model guardrail in `swarm:orchestrator`'s boundary (`extensions/swarm/commands.ts`, `extensions/swarm/boundary.ts`) that allows only explicit string-literal low/mid roles (`"smol"`, `"@smol"`, `"@tiny"`, `"@task-free"`, `"@task-low"`, `"@task-mid"` with optional thinking suffix) or user-tagged `"m<N>"` models, blocking omitted, dynamic, colon-colliding (`@task:low`, etc.), and flagship/unlisted models before execution.

### Changed

- Updated the shared copies of `model-policy.ts`, `tool-entry.ts`, `user-intent.ts` to oh-my-omp/shared@afd2c4e.
- Bound the shipped roster agents (`task:high`, `task:mid`, `task:low`, `task:readonly`, `task:free`, `discuss:divergent`, `discuss:steady`, `mentor:default`, `reviewer`) to colon-free `modelRoles` aliases (`@task-high`, `@task-mid`, `@task-low`, `@task-free`, `@discuss-divergent`, `@discuss-steady`, `@mentor-default`, `@reviewer`) in frontmatter so subagents, `flow`, `fork_task`, and `eval` `completion()` share one authoritative model source while keeping `task.agentModelOverrides` as a per-agent override.
- Updated `flow`'s `agent(..., { model })` option to resolve configured `@<role>` aliases in addition to agent names, rejecting colon-colliding `@task:low`-style forms and unbound roles instead of falling back to the caller model.

## [0.13.1] - 2026-12-26

### Changed

- Updated the shared copy of `compact-handoff.ts` to oh-my-omp/shared@6a9fb87.

## [0.13.0] - 2026-12-26

### Added

- `user-prompt-inject` now attaches the shared main-session `user-intent` reconciler and supports the `{{user_intent}}` placeholder for reconciled intent snapshots plus un-reconciled human tail (freezing the initial prefix and delivering subsequent updates via trailing delta reminders).

### Changed

- Updated `PROMPT-INJECT-user-goal.md` to inject `{{user_intent}}` as supplementary background reference rather than full verbatim prompt/ask dumps.
- Updated the shared copies of `compact-handoff.ts` and `user-intent.ts` to match `oh-my-omp/shared`.

## [0.12.1] - 2026-12-25

### Changed

- Updated the shared copy of `request-head.ts` to oh-my-omp/shared@d7db8bb.

## [0.12.0] - 2026-12-25

### Breaking Changes

- `flow` runs a flow file instead of box definitions: TypeScript that defines `function flow(goal)`, where `agent(role, task, options)` runs a subagent, `sh(command)` runs a command and `map` runs its elements at the same time. Its ops are `start` (with `path` or `code`, and an optional `goal`), `continue`, `stop` and `status`; every other op is gone. Rewrite existing box definitions as a flow file; a flow started with an earlier version cannot be continued
- An object passed to a flow or its subagents, or returned by one, needs a `type` statement in the flow file, which becomes its JSON Schema; this takes the place of `out`. A result type that may be `null`, or has a field `error` or is a `Record` at its top, is refused
- An agent call in a flow returns its result or `{ error }`, and `sh` throws when the command exits non-zero. Retries, limits and rulings on open questions are written as ordinary code in the flow file
- `flow` needs the session's `eval` tool, whose JavaScript kernel runs the flow file
- With `task.isolation.apply` off, a flow no longer runs an agent that needs its own worktree: the call returns `{ error }`

### Added

- `continue` accepts an edited flow file: finished calls that stay the same keep their results, and only new and changed calls run
- `omp --restore` lets a flow that was running go on at once; after `omp --resume` it is stopped and names the calls that were cut off
- `help://flow/file`, `help://flow/agents` and `help://flow/running` help topics

### Changed

- The `flow:` agents yield their result as the type the flow file declares, and yield `error` with the full question or reason when they cannot finish
- The hand-back condition of a swarm orchestrator is satisfied by a command run with `sh` in a `flow` of its own that exited 0 on the checkout as it stands
- `fork_task` refuses an item whose child could not hand in its result: the source's tool list does not declare `yield` and the child's model is not known to call undeclared tools. Such work goes to `task`
- Where the `flow` tool is active, an `eval` cell refused for `agent()` or `workpool()` is pointed to `help://flow/file`
- `skill://omp-subagent-ng` shows complete flow files

### Fixed

- The `prepare` command of a flow's subagent also runs when the `fork_task` extension is disabled
- A `fork_task` child keeps the system prompt and tool list its source was sent with when omp-config is installed too, after a compaction and after a resume, and one short reminder says how its own session differs. Before, the reminder could retell the child a whole system prompt
- State a plugin restores after a compaction now also arrives when the compaction comes in the middle of a turn, and after a prompt that was interrupted before it was sent

### Removed

- Box definitions of `flow` and everything that belonged to them: `checks`, `raises`, `handle`, `bound`, `splits` with the `flow_split` tool, notes files, `noEscape`, and the ops `define`, `supply`, `run`, `execute`, `value`, `retract`, `keep`, `retry`, `answer`, `tell`, `agree` and `disagree`
- The eval helpers `flow.js` and `flow.py` with `flow.presets.swarm`, `flow.presets.loop` and `flow.merge`
- The `help://flow/incremental`, `help://flow/boxes`, `help://flow/lifecycle`, `help://flow/eval` and `help://flow_split/outcome` help topics

## [0.11.0] - 2026-12-24

### Breaking Changes

- `fork_task` no longer accepts `workspace: "isolated_from_source"`, since OMP does not allow isolated runs to be resumed; `shared` and `isolated_from_caller` work as before
- `flow` no longer hands an item's next session the changes of a session that failed, was cancelled or whose changes OMP could not merge: that session does the work again from the checkout. What a session handed back still reaches the next one, also with `task.isolation.apply` off

### Changed

- `task:readonly` delivers through `yield` again, and its result is checked against `{ report: string }` as before 0.10.3
- Updated the shared copies of `internal-url.ts`, `tool-entry.ts` to oh-my-omp/shared@3eae36e.

### Fixed

- A part of a split `flow` item that fires again is forked from the session that split, not from its own failed session

## [0.10.3] - 2026-12-24

### Changed

- `task:readonly` hands back its report as plain text, its final message, instead of wrapping it in a `yield` payload that was often rejected over malformed JSON; a dispatch that passes its own schema still gets `yield`

## [0.10.2] - 2026-12-24

### Changed

- `task:readonly` can use `bash` to look things up (`git log`, `gh pr view`, `jq`, …) and still shares the checkout; its prompt keeps it from editing files, triggering builds and waiting, the way omp's own `reviewer` works
- An agent that can write files is always dispatched into its own worktree: `task`, `fork_task` and flow boxes refuse it in the shared checkout, also when it is the only writer, when `isolated: false` or `workspace: "shared"` is given, and when the call is repeated. Read-only agents still share the checkout, and so do writers where isolation is not available (`task.isolation.enabled` off, plan mode, outside a git repository)
- `fork_task` without `workspace` runs in its own worktree wherever isolation is available, with or without `agent`
- `flow.presets.loop` agents are `isolated` by default, and `flow:verifier` declares `readOnly: true`, so it keeps running in the shared checkout

### Removed

- Path leases and the `lease-conflict` refusal: worktrees keep writers apart, and overlapping edits surface when a worktree is merged back. The `paths` of a `subagent_swarm` brief now only describe the scope of the work

## [0.10.1] - 2026-12-23

### Changed

- `swarm:orchestrator` keeps a todo with one item per stage, and the main agent is notified when an item overruns its estimate, with `swarm_message` as the way to act on it (needs the omp-todo-ng release that tracks the orchestrator)
- The orchestrator can no longer wait inside `bash` or `eval`: `sleep`, polling loops, `tail -f` and watch commands are refused, since no child result or notice reaches it while they run; it ends its turn instead, or puts an outside wait in a `flow` command box

## [0.10.0] - 2026-12-23

### Added

- A subagent whose todo item runs past its estimate notifies its direct parent automatically at 1, 2, 4, 8… times the estimate, with a ready `session_query` over that item's part of the transcript (needs omp-todo-ng)
- Added `help://flow/incremental`, `help://flow_split/outcome`, `help://swarm_message/rules` and `help://subagent_usage/reading` help topics
- `flow.py`, loaded in a Python `eval` cell with `%load skill://omp-subagent-ng/flow.py`, defines `flow` with the same functions as `flow.js`, sending the `flow` tool the same arguments and printing the same verdicts: options are keyword arguments (`no_escape=`, `inputs=`), a refused call raises `RuntimeError` with the verdict as its text, and NaN or ±Infinity in a call's arguments raises `ValueError` before anything is sent. `flow.presets.swarm`, `flow.presets.loop` and `flow.merge` return the same specs as in JavaScript and raise `ValueError` with the same texts. Loading it leaves only `flow` in the cell's namespace and writes no bytecode beside the skill
- `flow` op `tell` and `flow.tell(keys, note, closure)` in `flow.js` pass what ordinary code returns to a flow's sessions as a one-time message with a `note` saying what it is: a running session gets it at once, an item without one when its next session starts (listed under `messages waiting for a session` until then), and a box name reaches every item of the box with a session running or still to run. The message is not an input, so nothing becomes stale; it is kept in the flow's log until delivered, and one the host cannot deliver waits for the item's next session

### Changed

- Expanded the `swarm:orchestrator` prompt with guidance on `flow` `tell` mid-flight relay, independent read-only verifiers for multi-slice or high-stakes changes (full re-runs after fixes and `/tmp` scratch scripts), workspace isolation selection (`isolated: false` vs `isolated: true`), lean orchestrator context below the 55% fork-shake threshold without unnecessary upfront scouting waves, job-named slice briefs with negative scope and caller-covering acceptance, and clean replacement of looping children
- Updated the shared copy of `tool-entry.ts` to oh-my-omp/shared@cdfac9e.
- `help://flow/eval` starts with loading the helper, a Python cell of only `%load skill://omp-subagent-ng/flow.py` or a JavaScript cell of only `%load skill://omp-subagent-ng/flow.js`, and calls the flow through `flow.*` in every example; `tool.flow` is described as what the helper calls. The `flow` tool description's `help://flow/eval` line and `help://flow/incremental` name that `%load` cell
- `skill://omp-subagent-ng`, `help://flow/eval`, `help://flow/incremental` and the `swarm:orchestrator` prompt describe calling the flow from Python cells beside JavaScript ones, with a Python form of every helper example
- A Python `eval` cell that calls `tool.flow()`, `judge()`, `judge_batch()` or `completion()`, itself or in a script it runs with `%load`, is no longer refused: like JavaScript, it is refused only for `agent()` and `workpool()`, with the same reason as the JavaScript cell, word for word, in every delegation mode. In swarm mode a Python `tool.flow()` call runs and the host reports that the flow is not available in the session

### Fixed

- Sessions that turn `fork_task` off through `disabledExtensions`, such as `omp-light`, no longer report swarm delegation as broken: `subagent_swarm` stays usable and the orchestrator dispatches with `task` and `flow`. A `fork_task` that fails to load is still reported
- `flow.merge` in `flow.js` no longer reports a box or input named after an `Object.prototype` member (`constructor`, `toString`) as defined twice, and keeps a box or input named `__proto__`

## [0.9.0] - 2026-12-15

### Added

- A swarm orchestrator whose brief changes files and names a verification cannot hand back until a `flow` command box of its own has exited 0 on the checkout exactly as it stands at its final `yield`: each passing command box is recorded with the git tree it ran on, a later change (untracked files included) voids it in a git checkout, and the assignment carries a `# Hand-back condition` section saying so. A `yield` with `error`, read-only briefs and `verify: "none"` are not held back

### Changed

- `fork_task` shakes the inherited transcript whenever the source holds 55% or more of its own auto-compact limit, whatever the item's `shake` says; the source measures its context tokens and limit when it hands over its request (live, from another thread, or kept at park), a source with auto-compaction off is never forced, and the result notes `shake forced because the source holds N context tokens, P% of its L-token auto-compact limit`
- `task:low`, `task:mid`, `task:high` and `task:free` run the cheapest check that exercises their change before handing back, whether or not the assignment names one, and blaming a failure on existing code, another slice or something outside the assignment needs the same command failing the same way without the change; a shared-checkout `fork_task` child runs that scoped check too, but no install or whole-repository suite
- The `swarm:orchestrator` prompt keeps design and core logic with the orchestrator, carried out through `fork_task` `from: "self"`, gives every other slice one owner and one acceptance command, accepts through `flow` command boxes, and keeps `open` to what the session cannot check
- `wrap_up` no longer tells any orchestrator to record unverified work in `open`: an orchestrator under the hand-back condition is told to run the brief's verification as a `flow` command box before yielding, and any other to yield what is established and name in `result` the aspects it did not reach
- `task-completion-judge` no longer accepts a failure a file-changing worker puts on existing code, another slice or outside its assignment as a blocker unless the tool calls show the same failure without the worker's change

## [0.8.0] - 2026-12-11

### Added

- The `delegation-guard` extension keeps swarm delegation closed when it cannot load: in `swarm` mode the main agent's `task`, `fork_task` and `flow` calls and its spawns other than the orchestrator stay blocked, and when `fork_task`, `flow`, `subagent_swarm` or `swarm_message` did not register, the first prompt brings an error notice and a `<system-reminder source="omp-subagent-ng/delegation">` naming the missing entry points and the fix, instead of the main agent silently falling back to direct delegation; the `task` call `subagent_swarm` makes to start the orchestrator passes, and extensions OMP defers at startup are not reported as missing
- The `task:readonly` agent takes pure read-only slices (audits, lookups, claim checks) with `read`, `grep`, `glob`, `find`, `ast_grep`, `lsp` read actions and `web_search`; without its own `task.agentModelOverrides` entry it runs on the model set for `task:low`
- `strictTools: true` in an agent's frontmatter limits its subagent to the tools it declares plus `yield`, and `lsp` to read actions; `task:readonly`, `mentor:default`, `discuss:steady` and `discuss:divergent` declare it, and any other call is refused with the allowed list
- `subagent_swarm` takes `paths`: with `changes: "files"` they are leased to the orchestrator until its job settles, and a launch over a path another running swarm holds is refused. Subagents in a shared checkout lease the files they `edit`, `write`, `delete` or `ast_edit` until they yield, so the main agent and agents outside the holder's subtree get a `lease-conflict` refusal instead of racing the edit
- `task` and `fork_task` refuse a `task:low` item whose own assignment or `solutionSpace` asks it to run runtime E2E work (a real `omp` session, a PTY, a sandbox, a browser, an acceptance run), naming the item and pointing to `task:mid` or a `flow` `command` gate; paths, quoted names, negated clauses, the shared `context` and other tiers' items are not read
- `flow` op `execute` defines `boxes`, supplies every entry of `inputs` and runs in one call; every step is judged on the state the earlier steps leave, and when one is refused nothing is applied and each reason names its step. `flow.execute(spec, opts)` in `flow.js` makes the same call
- A `flow` command box takes `parse: "json"` or `parse: "lines"` to turn its output into a JSON value or an array of non-blank lines, and an optional `out` JSON Schema the parsed value must match; output that is not JSON fails with the new `parse` exception and a mismatch with `schema`

### Changed

- `flow` takes `boxes` and `inputs` as objects as well as JSON text, and `value` as any JSON value; a string `value` is still read as JSON text
- `task` items and `fork_task` items that give an explicit `outputSchema` default to `schemaMode: "strict"`; an explicit `schemaMode`, or an item without `outputSchema`, keeps its mode
- Leaf work defaults to `task:low`: the orchestrator prompt and the `task:low`, `task:mid` and `task:high` definitions send scoped edits, lookups and routine checks to `task:low`, pure read-only checks to `task:readonly`, and only cross-file synthesis, subtle debugging and real runtime E2E to `task:mid`; `task:high` lists `task:low` first in `spawns`, and `task:mid` consults its mentor only for genuine design or diagnostic ambiguity
- The `swarm:orchestrator` prompt carries an inline scout-fork pattern and a canonical one-call flow (extract with a `command` box, map on `task:low`, one gate), and scopes its strict boundaries to the orchestrator itself, so a fork of it edits its leaf slice
- The orchestrator's `bash` and `eval` run read-only inspection only: builds, tests, lints, installs, writes and other mutating commands are refused with a pointer to a `flow` `command` box, a verifier child or a subagent. Its active tools keep everything but `wait`
- A shared-checkout `fork_task` child is told to make the pure scoped change and leave builds, lints and tests to one verifier or `flow` `command` gate; an isolated child keeps the scoped verification mandate. The orchestrator's `split` check counts a whole-repository build or test run as an assignment of its own
- `task-completion-judge` judges a follow-up the parent sends after a delivered `yield` as a new round, against the follow-up and the tool calls made since it, instead of against the first assignment or not at all; a `yield` of `{status: "blocked", …}` backed by tool-call evidence of a blocker outside the worker's control passes without a todo reminder
- `isolation-nudge` no longer counts read-only roles (`readOnly: true`, or `strictTools` with read-only tools) as shared-checkout writers; `reviewer`, `flow:scout`, `flow:adjudicator` and `flow:guardian` declare `readOnly: true`

### Fixed

- `subagent_swarm`'s conflict check no longer stops a running orchestrator that did not answer the probe in time, errored or replied off format: the launch is refused as `probe_busy_or_uncertain` and the orchestrator keeps running; only an orchestrator whose session or job is gone is stopped
- A `fork:self` child of a swarm orchestrator can no longer call `task`, `fork_task` or `flow`, and the main agent can no longer reach an orchestrator's child through `agent://<orchestrator>.<child>/<path>` writes

## [0.7.6] - 2026-12-11

### Fixed

- `fork_task`, `flow` and `subagent_swarm` load again on omp 19.4.10 and later: those releases removed the `async.enabled` setting, so the three extensions failed to load with `Export named 'cfgAsyncEnabled' not found`; they now require only the session's background job manager, and their refusals no longer tell the user to turn on `async.enabled`

## [0.7.5] - 2026-12-10

### Changed

- Updated the shared copy of `context-delta.ts` to oh-my-omp/shared@488ca92.

### Fixed

- Compaction asks only subagents whose run is still open for `<subagent-progress>`: subagents and grandchildren that already yielded and only wait to be disposed are no longer asked or injected, and the side question keeps the subagent's tool definitions so it reads its warm prompt cache instead of rewriting it ([#110](https://github.com/oh-my-omp/omp-subagent-ng/issues/110))
- A role-chain call on a whole budget whose model reply was cut by the caller's timeout signal now ends as `deadline` instead of `aborted`, so `task-completion-judge` logs its 25 s timeouts as `why: "deadline"` and keeps `why: "aborted"` for external cancellation ([#113](https://github.com/oh-my-omp/omp-subagent-ng/issues/113))
- `task-completion-judge` shows the judge each tool result up to 16,000 characters and the submitted result up to 24,000 characters instead of 800 and 6,000, sizes its 60k-token budget with an estimate of about three ASCII characters per token instead of one, and tells the judge that a `…[N chars omitted]…` marker is the audit's own abridgement, so yields that did read their files are no longer bounced for "truncated" evidence ([#104](https://github.com/oh-my-omp/omp-subagent-ng/issues/104))
- `task-completion-judge` counts its 25 s deadline from the moment the `yield` hook starts, so the agent-definition lookup and the judge call share one budget: at the deadline the hook lets the `yield` through and aborts the judge request instead of hitting the host's 30 s handler timeout and leaving the request running, and concurrent terminal `yield`s of one subagent share a single review instead of starting a second judge call ([#112](https://github.com/oh-my-omp/omp-subagent-ng/issues/112))
- `task-completion-judge` lets a terminal `yield` through without another judge call once it has bounced the subagent for completeness and no todo reminder is still owed, instead of spending a judge request whose verdict could only pass ([#111](https://github.com/oh-my-omp/omp-subagent-ng/issues/111))
- `task-completion-judge` audits a subagent's tool calls from the first `session_init` of its current task, so a `session_init` the host re-records for the same task mid-run (for example when the system prompt changes at an idle reminder) no longer hides the earlier calls and gets the `yield` bounced for "0 tool calls" ([#103](https://github.com/oh-my-omp/omp-subagent-ng/issues/103))
- `task-completion-judge` shows the judge a backgrounded call's settled output from the host's `job_result` entry (marked as an error when the job failed) instead of only the `[backgrounded as …]` placeholder, so a `yield` that cites a finished background verification is no longer bounced for missing evidence ([#105](https://github.com/oh-my-omp/omp-subagent-ng/issues/105))
- `task-completion-judge` judges review, audit and evidence-check assignments by their findings: a subagent that covered its scope and reports, from what its tool calls read, that the reviewed work has a gap or is unproven now passes on its first `yield` instead of being bounced and told to fix the reviewed work or run its missing checks ([#106](https://github.com/oh-my-omp/omp-subagent-ng/issues/106))
- In swarm mode the eval guard refuses `agent()`, `workpool()` and Python `tool.flow()` cells by pointing at `subagent_swarm` and `help://subagent_swarm/brief` instead of the inactive `flow` tool and `help://flow/eval`; direct-mode refusals are unchanged ([#102](https://github.com/oh-my-omp/omp-subagent-ng/issues/102))
- Stopping a swarm orchestrator with `swarm_message` `stop`, or when the conflict probe finds it dead, now kills it through the host's agent-kill path: its turn is aborted, its session is disposed together with the background jobs it started, and it stays as an `aborted` row whose transcript remains at `history://<id>`, so late `async-result` deliveries or queued IRC messages no longer wake it and compaction no longer bills it a `subagent-progress` question ([#109](https://github.com/oh-my-omp/omp-subagent-ng/issues/109))
- `swarm_message` with `kind: "stop"` now stops an orchestrator in its idle keep-alive instead of refusing it as "not running … Do not revive finished orchestrators": the stop kills its registration through the host's agent-kill path, disposing the session and ending the keep-alive; other message kinds to an idle or finished orchestrator are still refused ([#107](https://github.com/oh-my-omp/omp-subagent-ng/issues/107))
- The dispatch gates of `task-split-check` and `fork_task` resolve the judge's role models once per dispatched batch instead of once per item, so judging a 6–7 item `task` call no longer blocks the main thread for hundreds of milliseconds re-reading the model pool; the next batch still resolves the current role assignments ([#108](https://github.com/oh-my-omp/omp-subagent-ng/issues/108))

## [0.7.4] - 2026-12-08

### Changed

- Narrowed `fork-task` prompt-hook return types to `DeltaStream["atPrompt"]`, documented `CACHE-PREFIX-EXEMPT` markers, and added `cache-prefix-exempt-e2e.json` coverage mapping.
- Updated the shared copies of `compact-handoff.ts`, `context-delta.ts` to oh-my-omp/shared@4fdd5fc.

## [0.7.3] - 2026-12-08

### Changed

- Updated the shared copy of `compact-handoff.ts` to oh-my-omp/shared@f01c91d.

## [0.7.2] - 2026-12-08

### Changed

- `subagent_swarm` now supports multiple concurrent orchestrators with an out-of-band conflict probe: launching orchestrator N probes all N-1 running orchestrators via `runEphemeralTurn` (reusing their prompt cache without touching transcripts or interrupting active turns), returns a combined conflict report if any report overlap, automatically treats timed-out or failing orchestrators as dead and stops them, and serializes same-turn launches per parent session to eliminate concurrent launch races.
- Added typed `swarm_message` tool (`answer`, `scope_change`, `fact`, `stop`) for messaging running orchestrators with explicit `<swarm-message>` envelopes and non-overridable `<orchestrator-boundary>` rules, while blocking free-form `write agent://<orch>` and grandchild `write agent://<orch>.<child>` bypasses in swarm mode and refusing revival of finished orchestrators.
- Enforced hard runtime boundaries on `swarm:orchestrator`: blocked direct filesystem `write`, `edit`, `ast_edit`, and `delete`; blocked final `yield` while child subagents are still running; stripped `wait` from orchestrator active tools so async child results wake it cleanly; and fixed `solutionSpaceOf` so `difficulty: "routine"` briefs no longer demote the orchestrator's own `auto` thinking level to `low`.
- `swarm:orchestrator` now uses `spawns: "*"` so project/user custom agents in `.omp/agents/` can be dispatched without manually overriding the orchestrator definition (nested `swarm:orchestrator` spawns remain blocked by `before_subagent_spawn`, and disabled built-ins remain blocked by `task.disabledAgents`); its prompt explicitly instructs naming `agent` on every `task` call (defaulting to `task:mid`).
- `subagent_swarm` now runs preflight before spawning the orchestrator and appends `# Runtime environment` to the brief with `fork_task` availability (adapting orchestrator context when `fork_task` is absent, e.g. light mode), Git isolation root status (warning explicitly when `cwd` is not a Git repository), and discoverable project/user custom agents; `request` documentation now explicitly excludes emotional venting, meta-reprimands directed at the main agent, and harness/system nudges.
- `isolation-nudge` stays silent when `cwd` is not inside a Git repository instead of demanding `isolated: true` where worktree creation cannot succeed; synced `omomp-shared/tool-entry.ts`.

## [0.7.1] - 2026-12-07

### Changed

- Updated the shared copy of `compact-handoff.ts` to oh-my-omp/shared@36a78f2.

## [0.7.0] - 2026-12-06

### Breaking Changes

- `delegation` defaults to `swarm`: without a setting the main agent holds `subagent_swarm` instead of `task`, `fork_task` and `flow`, and hands work to the `swarm:orchestrator` subagent; set `delegation` to `direct` to keep the old tools on the main agent

### Changed

- The `fork_task` and `flow` tool cards draw their sessions as native agent rows (status, model, stats), the way the host's `task` card does, instead of the raw tool output; in the terminal each card starts with a head row of its label and the most telling arguments. A `flow-split` request carries details and draws its parts with Agree and Disagree buttons: Agree approves the split, Disagree asks for a reason and lets the session continue with it, and answering a request that is no longer waiting shows a notify ([#82](https://github.com/oh-my-omp/omp-subagent-ng/issues/82))

### Fixed

- A `fork_task` call that fails before any subagent row exists (such as a preflight failure for an unknown agent) shows `Failed:` and the reason on its card in the terminal and in Tern, instead of an empty card. The final `fork_task` and `flow` cards no longer draw a running timer for sessions that were still pending or running when the result was recorded; live state stays in the tray, and the timer counts on only while the result is still streaming ([#84](https://github.com/oh-my-omp/omp-subagent-ng/issues/84))
- The `background` badge on `fork_task` agent rows follows the omomp language (`后台` in Chinese) ([#87](https://github.com/oh-my-omp/omp-subagent-ng/issues/87))

## [0.6.0] - 2026-12-05

### Added

- Swarm delegation: the plugin setting `delegation` (`direct` by default, or `swarm`) decides how the main agent delegates. Under `swarm` the main session's active tools lose `task`, `fork_task` and `flow` and gain `subagent_swarm` (reapplied before each prompt, and the main session's own spawns other than the orchestrator are blocked), which starts one `swarm:orchestrator` subagent from a brief (goal, the user's words, deliverable, aspects, known facts, `difficulty`, `stakes`, surface, shared reading, verification, `changes`, constraints) and wakes the main agent once with its `{result, evidence, open}`. A session runs one orchestrator at a time: `subagent_swarm` is refused while it runs and points to `write agent://<id>`. The orchestrator alone holds `task`, `fork_task` and `flow`, cannot start another orchestrator (a subagent's spawn of `swarm:orchestrator` is refused), plans the brief into small single-aspect assignments on the cheapest fitting tier, reads a shared base once and forks it, and asks `agent://parent` only what the user must decide. It runs on `task.agentModelOverrides["swarm:orchestrator"]`, else on the main agent's model, and needs `task.maxRecursionDepth` of 2 or more, or -1; below that the session keeps `direct` with a warning. `help://subagent_swarm/brief` explains the fields and how to follow a running orchestrator
- The subagent roster (`task:high`, `task:mid`, `task:low`, `task:free`, `mentor:default`, `discuss:steady`, `discuss:divergent`, `reviewer`) and its authoring notes now ship with this plugin instead of omp-config; the notes describe the depth-5 recursion cap and the swarm depth layout, and `task:high` no longer assumes its children sit at the cap
- The dispatch extensions `task-split-check`, `isolation-nudge`, `task-completion-judge`, `task-result-guard`, `user-prompt-inject` and `subagent-usage` (`subagent_usage` tool, `/subagent-usage`) now ship with this plugin instead of omp-config, keeping their extension names and the `@task-split-check` and `@task-completion-judge` model roles. The `subagent_usage` consent is this plugin's `subagent-usage.enabled` setting, so run `/subagent-usage on` again to use it; custom `PROMPT-INJECT-*.md` templates are still read from `<agentDir>/extensions/user-prompt-inject/` and from a project directory or its `.omp/`
- `flow.merge(...specs)` in the `flow.js` helper combines specs or plain boxes maps into one spec, and throws when two of them define a box of the same name, give one input different values, or set `noEscape` both ways, instead of a later spec silently replacing an earlier one's box (such as two presets' default `gate`)

### Changed

- `task-split-check`'s `split` check judges the dispatches of the `swarm:orchestrator` session only, the session that dispatches the workers in swarm mode, instead of the main session's

### Fixed

- A `flow` reference to a field of a box with many items (`work.files`) is the array of that field of every item instead of a value that never resolves and keeps the reading box waiting forever
- `<box>.<field>[]` on a box with many items fans out each item's array under that item's path (`scout#2`'s slices make `work#2.0`, `work#2.1`), so retracting `scout#2` removes only what was fanned out of it; an item whose array is empty makes no item and is not reported `unpaired`
- Several `[]` inputs pair an element at a shorter path with every longer path that continues it, so a box zipping a split item's leaves (`work#0.0`, `work#0.1`) with an input that did not split (`scout.slices[]` at `0`) no longer reports every path `unpaired` and completes; a check there reopens the checked item whose path covers its own

### Removed

- `design/flow`, whose description of `noEscape` as a mode for unattended flows contradicted the flow's REPL design; `help://flow/lifecycle` now describes `noEscape` as keeping a stretch of the flow from asking you

## [0.5.5] - 2026-12-02

### Fixed

- `fork_task` works again from a main session under omp 19.4.0's default `task.maxRecursionDepth` of 1: the depth guard now refuses only when the caller itself has reached the cap, the same rule the host uses for `task`; a forked child that starts at the cap runs without `task` ([#79](https://github.com/oh-my-omp/omp-subagent-ng/issues/79))
- The `flow` extension (the `flow` and `flow_split` tools and the eval guard) loads on omp 19.4.0 again, and `omp plugin upgrade`/`install` of this plugin passes the host's extension validation: omp 19.4.0 no longer exports `resolveReadPathAsync` from `@oh-my-pi/pi-coding-agent/tools/path-utils`, so the eval guard resolves a standalone `%load` script with the host's async `resolveReadPath` ([#77](https://github.com/oh-my-omp/omp-subagent-ng/issues/77))

## [0.5.4] - 2026-11-29

### Changed

- A Python `eval` cell that calls `judge()`, `judge_batch()`, `completion()` or `tool.flow()` is refused before it runs as well, since Python cells only compute; the reason for any refused Python cell names the calls, asks for a JavaScript eval cell and points to `help://flow/eval` for `agent`, `workpool` and `tool.flow` and to `help://eval/judge` for `judge`, `judge_batch` and `completion` ([#58](https://github.com/oh-my-omp/omp-subagent-ng/issues/58))

## [0.5.3] - 2026-11-28

### Changed

- `omp-subagent-ng` emits an empty-state compaction exclusion claim when no subagents are in flight at compaction so summaries do not report finished prefix subagents as still running, and updates `omomp-shared/compact-handoff.ts` to `COMPACT_HANDOFF_REVISION = 3` ([#69](https://github.com/oh-my-omp/omp-subagent-ng/issues/69))

### Fixed

- `flow`, `flow_split` and `fork_task` treat an argument whose value is empty (a blank string, `[]`, `{}` or `null`) as if the field had not been written: `flow` no longer refuses a call because a field of another op was written with an empty value, `flow` op `stop` with a blank `reason` records the same stop as an omitted one, a `fork_task` `outputSchema` of `{}` delivers by the role's own output definition as an omitted one does, and a `tasks` element that is empty (such as `{}`) refuses the call with the element's index instead of dispatching ([#54](https://github.com/oh-my-omp/omp-subagent-ng/issues/54))

## [0.5.2] - 2026-11-27

### Changed

- An `eval` cell whose source, including a script it runs with `%load`, calls the eval prelude's `agent()` or `workpool()` is refused before it runs, in the main session and in subagent sessions, with a reason naming the function and pointing to `help://flow/eval`: subagents started from eval go through the `flow` tool, whose background job is not cancelled when the cell is interrupted ([#57](https://github.com/oh-my-omp/omp-subagent-ng/issues/57))
- The daily `omomp-check` run, and a manual run with `report_issue` set, keeps one tracking issue in this repository open while the check fails, naming the first failing stage, its error and the `@oh-my-pi/*` versions, and closes it once the check passes; the check now also runs the `oh-my-omp/shared` gate on both extensions ([#43](https://github.com/oh-my-omp/omp-subagent-ng/issues/43))

## [0.5.1] - 2026-11-26

### Fixed

- `help://flow/eval` documents `flow.define(boxes, opts)` and that it passes `opts.noEscape`, instead of saying the helper takes the boxes only and that changing `noEscape` needs a direct `tool.flow` call

## [0.5.0] - 2026-11-26

### Added

- A box may take several `[]` inputs, which pair by leaf path: item `review#2` takes the element at path `2` of every `[]` input; a path only some of them reach gets no item, is reported `unpaired` in the verdict and keeps the flow from becoming `complete` ([#36](https://github.com/oh-my-omp/omp-subagent-ng/issues/36))
- `checks` names one agent box or a non-empty array of them, and the checking box may be an agent box as well as a command box: an agent check rejects by yielding `{"status": "reject", "feedback": "…"}`, and a rejection reopens every checked item at the check's path at once ([#36](https://github.com/oh-my-omp/omp-subagent-ng/issues/36), [#37](https://github.com/oh-my-omp/omp-subagent-ng/issues/37))
- A session reopened by a check is given, beside its earlier handoff and the check's output or `feedback`, the values the check was given in that round ([#37](https://github.com/oh-my-omp/omp-subagent-ng/issues/37))
- `flow` op `define` takes an optional boolean `noEscape` for flows that run unattended: while it is on, `run` is refused until every input a box takes is supplied, sessions are offered only the raise types some box answers, a split request that passes its checks is approved without a message to the author, `session`, `timeout`, `protocol` and `schema` failures that the box's `handle` does not name fire the item once more, and the verdict carries a `noEscape: on` line ([#36](https://github.com/oh-my-omp/omp-subagent-ng/issues/36), [#37](https://github.com/oh-my-omp/omp-subagent-ng/issues/37))
- `flow.js` adds `flow.use(spec, opts)`, which defines a `{ boxes, inputs?, noEscape? }` spec or a plain boxes map and supplies its inputs, and the presets `flow.presets.swarm(options, ...workers)` and `flow.presets.loop(options, ...agents)`, which return such specs; `flow.define(boxes, opts)` passes `opts.noEscape` ([#38](https://github.com/oh-my-omp/omp-subagent-ng/issues/38))

### Changed

- `flow:adjudicator` rules in two levels: inside the flow its ruling resumes the worker without waking anyone, and it may send the worker back to probe while the item has sessions left under `bound`; only a product, scope or trade-off question that neither the code facts nor the request decide leaves the flow, as an outward raise such as `ask_user` that its box declares, and under `noEscape` that raise is not offered ([#37](https://github.com/oh-my-omp/omp-subagent-ng/issues/37))
- An item's last allowed session is offered no raise type, so a raise from it fails with `protocol` instead of `bound_exceeded`; `bound_exceeded` is left for a check that rejects the result of an item's last allowed session, in which case no checked item is reopened ([#37](https://github.com/oh-my-omp/omp-subagent-ng/issues/37))
- A box with `splits` takes exactly one `[]` input, and a check of a box with many items reaches it only through `[]` inputs along boxes that do not split and may not split itself; `run` is refused for any other wiring ([#36](https://github.com/oh-my-omp/omp-subagent-ng/issues/36))

## [0.4.0] - 2026-11-23

### Breaking Changes

- The plugin is renamed from `omp-subagent-more` to `omp-subagent-ng`: the package name and install URL (`https://github.com/oh-my-omp/omp-subagent-ng`), the model role `@omp-subagent-ng`, the skill `omp-subagent-ng` (`skill://omp-subagent-ng/flow.js`), the topic namespaces, reminder sources and log lines all use the new name; subagent progress recorded in sessions by earlier versions still loads

### Added

- The `flow` tool runs a flow of boxes, fresh subagent sessions and shell commands wired to each other by name, from one append-only log per session: one background job starts every ready item and wakes the main session once when the flow comes to rest or stops; fan-out (`<box>[]`), wired raises (`<box>!<type>`), checks that reopen the checked item, forced handoffs, per-item notes files, workspace carried between sessions of an item across models, named runtime exceptions that stop the flow, and stale results after a definition, agent prompt or model setting changes
- `rejects` on a check box names the exit codes that reject the checked result (`[1]` when absent); any other non-zero exit of a check is the `exit` exception
- `splits` on a fanned, isolated agent box lets a session ask the flow's author for a split with its `flow_split` tool: the call carries the parts and the details for the author and blocks until the author answers with `flow` op `agree`, or op `disagree` and a `reason`, which the session continues with. After an agree the session yields `{"status": "split", "handoff": …}`, each approved part becomes an item of the same box (`work#0.0`, `work#0.1`) whose first session is a fork of the splitting session in its own worktree, without shake; `<box>[]` fans out over the leaves by path, `<box>` is the array of the leaves' results, and no session joins the parts
- `flow.agree(key)` and `flow.disagree(key, reason)` in `flow.js` answer a split request from an eval cell
- The agents `flow:scout`, `flow:worker`, `flow:adjudicator`, `flow:guardian` and `flow:verifier`, with their own system prompts and no model of their own; a box's `model` names the tier they run on
- `%load skill://omp-subagent-ng/flow.js` defines `flow.*` for eval cells: each call takes JavaScript values, prints the verdict and throws when refused
- A box's `prepare` command runs in the subagent's workspace after inherited changes are applied and before its first turn, as part of the same start of every subagent that applies `fork_task` overlays

### Removed

- `skill://omp-subagent-ng/orchestrate.js` and its `orchestrate(spec)`, `drive()` and `answer()`: answering continued the same subagent session, and its state lived in the eval kernel; `flow.js` replaces it

### Changed

- Updated the shared copy of `compact-handoff.ts` to oh-my-omp/shared@db9dde4.
- `workspace: "isolated_from_source"` in plan mode is refused with `child-not-isolated` and a reason that names plan mode, instead of one that also named an explicit `workspace: "shared"`, which that field cannot combine with

## [0.3.1] - 2026-11-23

### Changed

- Added `compact-handoff.ts` to `omomp-shared` from `oh-my-omp/shared@8f2c5e5`
- Updated `subagent-progress` (`withProgress` and `registerSubagentProgress`) to splice `<subagent-progress>` via `computeSafePostCompactInsertIndex` past `anthropicCompaction` `assistant` + `toolResult` fold boundaries and register `omp-subagent-more` as a `plugin-managed` `StatefulHarnessHandoff` in the shared compact coordinator (silently gated when no live subagents exist)

## [0.3.0] - 2026-11-22

### Added

- A fork child is told, as `<system-reminder source="omp-subagent-more/fork-diff">`, which tools its copied declaration names but it has no registration for, which of those are registered again, and which context files under its working directory are missing from, new to or changed against the source's system prompt, or sit at another path with the same content, each read from disk at the time; the reminder is replaced when the difference changes and withdrawn when nothing differs ([#24](https://github.com/oh-my-omp/omp-subagent-more/issues/24))

### Changed

- Migrated `fork_task` tool documentation topic pointers from `xd://fork_task/*` to `help://fork_task/*` and removed the outdated `write xd://yield` note from the fork `yield` instruction for omp 19.1.0 compatibility
- Updated the shared copy of `context-delta.ts` to oh-my-omp/shared@3d09cd4.
- A fork child's id is allocated from the requested `name` the way `task` allocates it: `Probe`, then `Probe-2` when an earlier agent of the session holds `Probe`, without the four-character suffix; an omitted `name` gets a generated name instead of `Fork_…` ([#23](https://github.com/oh-my-omp/omp-subagent-more/issues/23))
- Every request of a fork child declares exactly the source's tools, also when the child runs another model or the source declares no `eval`; the child's own tools are no longer appended to the declaration ([#23](https://github.com/oh-my-omp/omp-subagent-more/issues/23))
- Request copies, parked sources' requests, workspace starts, inherited overlays and staged transcripts live in the OMP session's artifacts directory; `$TMPDIR/omp-fork-task/` is no longer created and no startup sweep runs ([#23](https://github.com/oh-my-omp/omp-subagent-more/issues/23))
- Every fork child delivers its result only by calling `yield` directly: `fork:self` declares `structured: true` and a default `output` of `{report: string}`, a role named in `agent` lends its `output`, and the caller's `outputSchema` still comes first ([#25](https://github.com/oh-my-omp/omp-subagent-more/issues/25))
- The `yield` instructions reach every fork child, whatever model it runs and whether the source declared `eval`; they tell the child to call `yield` as a direct function call, and the fork notice no longer offers finishing with a final report ([#25](https://github.com/oh-my-omp/omp-subagent-more/issues/25))
- A fork child running in another working directory than its source, such as an isolated worktree, learns both directories and the repository roots whose relative paths correspond from the `omp-subagent-more/fork-diff` reminder; the fork notice no longer forbids paths under the parent's checkout ([#26](https://github.com/oh-my-omp/omp-subagent-more/issues/26))
- When the host pins a fork child's final reminder to `yield`, which the replicated declaration does not name, the request goes out without that pin instead of being forced onto `eval` ([#25](https://github.com/oh-my-omp/omp-subagent-more/issues/25))

### Fixed

- A fork child no longer fails before its first turn with "cannot clone source tool" when the source declared a tool the child has no registration for; the child runs with the tools OMP registered for it ([#23](https://github.com/oh-my-omp/omp-subagent-more/issues/23))
- A fork child is no longer told to call `yield` from an `eval` cell, which OMP rejects; the plugin no longer re-emits a `yield` submitted from `eval` as a tool event ([#25](https://github.com/oh-my-omp/omp-subagent-more/issues/25))

## [0.2.1] - 2026-11-21

### Changed

- Updated the shared copy of `context-delta.ts` to oh-my-omp/shared@80068ad.

## [0.2.0] - 2026-11-20

### Added

- When a session compacts, every live subagent below it (running or idle) is asked, the same way `/btw` asks, what it is responsible for, its goal and how it is doing it. Replies that arrive before the summary, or within 10 s after it, are placed in a `<subagent-progress>` block right after the compaction summary in every later request of that session and recorded once as an `omp-subagent-more.subagent-progress` session entry; a subagent still silent 10 s after the summary is cancelled and left out, and with no reply nothing is added ([#19](https://github.com/oh-my-omp/omp-subagent-more/issues/19))

### Changed

- `xd://fork_task/limits` lists `steps` among the host `task` fields a fork item does not take: a host item takes `steps` in place of `task`, and a fork item takes one `task`; the list no longer names `sourceSession`.

## [0.1.1] - 2026-11-19

### Changed

- Updated the shared copy of `i18n.ts` to oh-my-omp/shared@33dbe00.

## [0.1.0] - 2026-11-12

### Added

- `fork_task` and the `fork:self` agent, moved from omp-config's local `fork-task` extension with the same parameters, results, rejection codes, topics (`xd://fork_task/limits`, `xd://fork_task/batch`) and staging under `$TMPDIR/omp-fork-task/`. The hidden reminder it delivers is now `<system-reminder source="omp-subagent-more/fork-task">`.
- The report-limit check on `fork_task`: items whose `agent` is `task:*` or omitted are blocked when the shared `context` or the item's `task` caps the length of the worker's report. The model comes from the role `@omp-subagent-more`, then the `default` chain; no model or no verdict lets the call run. Each judged call logs `omp-subagent-more report-limit verdicts`.
- The skill `omp-subagent-more` with the eval JS library `orchestrate.js` (`%load skill://omp-subagent-more/orchestrate.js`): `orchestrate(spec)` runs items of one or more subagent stages without a global barrier; each stage yields `done` with schema-checked data or `needs_input` with a question; `drive()` returns on every new question, `answer(id, text)` continues the same subagent.

### Changed

- Moved the documented install command to the `release` branch, which a daily 02:00 GMT+9 run advances by promoting `## [Unreleased]` into a tagged version section
