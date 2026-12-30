SUBAGENT PITFALLS
=================

The *.md files here are the agent definitions this plugin ships, under `internal/agents/`.
The host only scans the package's top-level `agents/`, so it does not see these definitions
by itself: once the plugin's model allowlist is valid, the plugin attaches `internal/` to
a session's discovery roots, and only then do these definitions become discoverable.
`reviewer` is not one of them; it is the host's bundled definition, used as-is. Every
item below was observed on this machine, not inferred from docs. The host settings named
below (`task.disabledAgents`, `task.maxRecursionDepth`, `task.structured`) live in
omp-config's `agent/config.yml`. Harness references: omp://task-agent-discovery.md,
omp://task.md, omp://wait.md

This file is .txt on purpose. See item 13.
Simplified Chinese version: README.zh-CN.txt (same items, kept in step with this file).


1. No `spawns` key means the child holds a `task` tool that can never spawn anything
-------------------------------------------------------------------------------------
With neither `tools` nor `spawns` in the frontmatter, the child session gets an empty
spawn policy while `task` stays in its tool list. Every call is then refused at
preflight:

    Cannot spawn 'mentor:default'. Allowed: none (spawns disabled for this agent)

A missing `spawns` only defaults to "*" when the `tools` list itself contains `task`
(backward-compat behaviour, omp://task-agent-discovery.md, "Agent definition shape").
Declare neither and you get a dead tool. Prompt wording cannot work around this.


2. Prefer an explicit allowlist over `spawns: "*"`
---------------------------------------------------
The two forms differ in what an omitted `agent` field resolves to:

    spawns: "*"        -> omitted `agent` resolves to the bundled `task`
    spawns: a, b, c    -> omitted `agent` resolves to the first listed name

Under "*" that silent default is the bundled `task`, whatever the user has configured
for it: if `task` is in `task.disabledAgents` the call fails preflight (item 3), and if
it is not, the call quietly spawns the bundled `task` instead of a shipped role. An
explicit list closes that trap — but choose the first entry deliberately, because it is
the silent default. `task-high.md` lists `task:low` (the default leaf tier) first;
`swarm-orchestrator.md` keeps `spawns: "*"` so project and user agents stay reachable,
and its prompt makes it name `agent` on every call; `task-low.md` and `task-mid.md`
list only `mentor:default`; `task-free.md` and `task-readonly.md` omit `spawns` and the
`task` tool altogether.


3. Names in `task.disabledAgents` fail even when allowlisted
-------------------------------------------------------------
This plugin does not disable any of the host's default agents (`task`, `scout`,
`sonic`, `security-reviewer`, `reviewer`); whether a name sits in
`task.disabledAgents` is the user's own configuration. The mechanism itself is
unconditional, though: a name that *is* listed there fails preflight even when an
allowlist names it — listing one in `spawns` does not revive it, so any attempt to
spawn a disabled agent (such as a definition with `spawns: scout` while `scout` is
disabled) is refused. Ordinary `task` calls must name `agent` explicitly; relying on
the default walks into item 2.


4. Recursion depth 5: depth-5 sessions are leaves
-------------------------------------------------
`task.maxRecursionDepth` is 5 (OMP's default is 1 since 19.4.0, which would leave
depth-1 workers without `task`). A session at depth 5 has its `task` tool *stripped* and
its spawn policy cleared. The main session sits at depth 0 and keeps its native `task`
tool alongside the plugin's `subagent_swarm`; the orchestrator that `subagent_swarm`
starts sits at depth 1 and the workers it dispatches at depth 2, so every such worker
still reaches its own `mentor:default` at depth 3; a `task:high` worker can fan out to
depth-3 workers, which reach their mentors at depth 4.

Consequence: whatever is handed to a session at depth 5 must be executable as-is,
never "decompose this further", and a worker at depth 5 cannot reach its own
`mentor:default`.

Observed: a `task:free` child at the cap had no `task` tool in its tool list.


5. Every child must deliver through `yield`; with only `yield`, prose is lost
------------------------------------------------------------------------------
`task.structured` is `true`, so every task child has the `yield` tool and
must finish through it: the `yield` payload is the result its parent receives. The
definitions here declare the `output` schema `{ report: string }`, with two exceptions:
`swarm-orchestrator.md` declares `result`, `evidence` and `open`, and the `flow-*`
definitions declare none, since each call in a flow file passes the schema of its own
result. Without a schema a structured run accepts any object and each child picks its
own shape. Without structured mode a child gets no `yield`
tool at all, so do not turn the setting off while these definitions require `yield`.

`mentor-default.md` declares `tools: []`, so `yield` is its only tool. Observed failure
chain when it answered in prose instead:

    writes the full answer as plain prose, no tool call
      -> harness injects "Last turn had no tool call -> session idle"
      -> the forced follow-up `yield` carries nothing
      -> job ends `failed (exit 1)` + "Subagent called yield with null data."

and `agent://<id>` held no answer at all. Its Dialogue section therefore requires the
opening answer in the `yield` payload and forbids ending a turn with text only.


6. `agent://` and `history://` are not the same thing
------------------------------------------------------
    agent://<id>            the consumption channel; the `yield` payload lands here
    history://<id>          the full transcript, showing how it actually proceeded
    agent://<id>/field      pull one field (path segments, `/items/0`) out of a structured result

A failed job can leave a perfectly good transcript behind an empty artifact (item 5).
When debugging a failed child, read `history://` first; job status alone misleads.


7. Job ids expire, agent ids do not
------------------------------------
Job rows are process-local and disappear roughly five minutes after settling. After
that the agent id is the only handle: `write agent://<id>`, `agent://<id>`, `history://<id>`.


8. A child stays reachable after it yields
-------------------------------------------
Yielding moves a child to idle, and later to parked, but a `write agent://<id>` message
wakes it with its context intact; it answers with a new `yield`, which reaches the
sender as a fresh task result. That is how discussants and mentors do multiple rounds. Spawning a
fresh one to continue the same topic throws away everything it read and pays for it
again.


9. Plan mode silently rewrites the child
-----------------------------------------
While the parent is in plan mode, children are wrapped read-only: tools cut to
read/grep/glob/web_search, spawns cleared, prewalk cleared. When debugging a spawn
problem, confirm you are not in plan mode first, or you are measuring the wrapper
rather than the agent definition.


10. Editing an agent file needs no restart
-------------------------------------------
Settings are reloaded and agents rediscovered before each dispatch, over discovery
roots that include the attached `internal/` while the plugin is active, so an edit here
takes effect on the next spawn. Already-running children keep the prompt they started
with; there is no hot reload for a live agent.


11. Names are case-sensitive and first-wins
--------------------------------------------
Project `.omp/agents` overrides user `~/.omp/agent/agents`, custom overrides bundled,
and within one directory files are read in lexicographic filename order with duplicate
names dropped. `Task` and `task` are two different agents.


12. One broken definition does not take the others down
--------------------------------------------------------
A frontmatter failure in a custom agent file is logged as a warning and the file is
skipped. Only bundled parsing is fatal. So a file you broke presents as "that agent
mysteriously does not exist" rather than as a parse error — check ~/.omp/logs for the
warning instead of expecting a failure at the call site.


13. Do not leave a non-agent .md in this directory
---------------------------------------------------
With `internal/` attached (see the introduction), every .md here is parsed as an
agent-definition candidate. A plain note produces, on every discovery pass:

    warn "Failed to read agent file"
    AgentParsingError: Failed to parse agent: Invalid agent field: .../<file>.md

Observed twice per single spawn. Harmless per item 12, but it is permanent log noise
on every dispatch. Keep notes as .txt — non-markdown files are never scanned.


14. `completionJudge: true` opts the agent into completion judging
------------------------------------------------------------------
The `task-completion-judge` extension intercepts terminal structured `yield`
calls only from subagents whose definition file declares `completionJudge: true`
in its frontmatter. Unknown frontmatter keys are ignored by the host, so the
key is safe to add. The frontmatter is read with omp's own parser: only the
YAML boolean `true` under `completionJudge` (or `completion-judge`) counts; a
quoted `"true"`, another key casing, or a frontmatter that does not parse does
not. Without it the subagent's yields pass unjudged. The shipped
`task-mid` and `task-low` declare it; `task:high`, `task:free` and `task:readonly` do not.


15. `splitCheck: true` opts the agent into the `split` dispatch check
----------------------------------------------------------------------
The shared dispatch gate's `split` check intercepts `task` and `fork_task` dispatches
in the swarm orchestrator's session (`swarm:orchestrator`) only, for items whose
`agent` definition file declares `splitCheck: true` in its frontmatter. Unknown frontmatter keys are ignored by
the host, so the key is safe to add. As in item 14, only the YAML boolean `true`
under `splitCheck` (or `split-check`) counts. Items without `agent` are not
split-checked. The shipped `task-mid` and `task-low` declare it;
`task:high`, `task:free` and `task:readonly` do not.


16. `tools` is only a starting set; `strictTools: true` makes it the limit
--------------------------------------------------------------------------
The host can hand a subagent tools its `tools` list does not name, so a definition
that lists only read tools is not read-only by itself. The `role-guard` extension
refuses, in a subagent whose definition declares `strictTools: true`, every call to a
tool outside `tools` and `yield`, and every `lsp` action that is not a read
(`diagnostics`, `definition`, `references`, `hover`, `symbols`, `type_definition`,
`implementation`, `status`, `capabilities`). As in item 14, only the YAML boolean
`true` counts. The shipped `task-readonly`, `mentor-default`, `discuss-steady` and
`discuss-divergent` declare it. The isolation gate refuses to dispatch an agent into
the shared checkout unless its role is a reader: its tools are all read-only, it
declares `readOnly: true` (`task-readonly.md` and the `flow-*` roles other than
`flow-worker`, which keep `bash`), or it declares `strictTools: true` with only
read-only tools and `lsp`. The host's bundled `reviewer` is not a reader under this
test: it keeps `bash`, so the gate treats it as able to write, and dispatching it
requires `isolated: true`. `fork_task` records the source agent's name
(`sourceAgent`) on the fork replica so `fork:self` children inherit `strictTools: true`
enforcement, and the gate judges a fork by its source agent's role.
