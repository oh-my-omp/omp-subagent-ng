SUBAGENT 陷阱
=============

这里的 *.md 是本插件随包发布的 agent 定义，位于 `internal/agents/`。宿主只扫描包根下的
`agents/`，本身看不到这个目录：插件的模型 allowlist 有效后，插件把 `internal/` 接到会话的
发现范围上，这些定义才变得可发现。`reviewer` 不在其中，它是宿主内置的定义，原样使用。
下面每一条都是在本机实际观察到的，不是从文档推断的。下文提到的宿主设置
（`task.disabledAgents`、`task.maxRecursionDepth`、`task.structured`）
写在 omp-config 的 `agent/config.yml` 里。
harness 参考：omp://task-agent-discovery.md、omp://task.md、omp://wait.md

本文件刻意用 .txt，见第 13 条。
英文版：README.txt（条目相同，与本文件同步修改）。


1. 没有 `spawns` 键时，子会话拿到一个永远派不出任何东西的 `task` 工具
-------------------------------------------------------------------
frontmatter 里既没有 `tools` 也没有 `spawns` 时，子会话得到一个空的派发策略，而 `task`
仍留在它的工具列表里。之后每次调用都在 preflight 被拒：

    Cannot spawn 'mentor:default'. Allowed: none (spawns disabled for this agent)

只有当 `tools` 列表本身包含 `task` 时，缺失的 `spawns` 才默认为 "*"（向后兼容行为，
omp://task-agent-discovery.md 的 "Agent definition shape"）。两个都不写，就得到一个死工具。
prompt 的措辞无法绕过这一点。


2. 优先用显式 allowlist，而不是 `spawns: "*"`
---------------------------------------------
两种写法的区别在于省略 `agent` 字段时解析到哪里：

    spawns: "*"        -> 省略的 `agent` 解析为内置的 `task`
    spawns: a, b, c    -> 省略的 `agent` 解析为列出的第一个名字

在 "*" 下，这个不声不响的默认值就是内置的 `task`，与用户如何配置它无关：如果 `task` 在
`task.disabledAgents` 里，调用会在 preflight 被拒（第 3 条）；如果不在，调用会悄悄派出
内置的 `task`，而不是本插件发布的角色。显式列表顺手堵上这个坑——但要慎重选第一项，
因为它是不声不响的默认值。`task-high.md` 第一项是 `task:low`（默认叶子档）；
`swarm-orchestrator.md` 保留 `spawns: "*"`，让项目与用户 agent 仍可派发，它的提示词
要求每次调用都写明 `agent`；`task-low.md` 和 `task-mid.md` 只列 `mentor:default`；
`task-free.md` 与 `task-readonly.md` 既不声明 `spawns` 也没有 `task` 工具。


3. `task.disabledAgents` 里的名字即使列进 allowlist 也会失败
-------------------------------------------------------------
本插件不会禁用宿主的任何默认 agent（`task`、`scout`、`sonic`、`security-reviewer`、
`reviewer`）；某个名字是否在 `task.disabledAgents` 里，取决于用户自己的配置。但机制
本身是无条件的：只要名字在列，即使 allowlist 写了它，也会在 preflight 被拒——把名字
写进 `spawns` 不会让它复活，所以任何派生已禁用 agent 的尝试（例如 `scout` 被禁用时
派发带 `spawns: scout` 的定义）都会被拒。普通 `task` 调用必须显式写 `agent`，否则
会掉进第 2 条。


4. 递归深度 5：深度 5 的会话是叶子
---------------------------------
`task.maxRecursionDepth` 是 5（OMP 19.4.0 起默认值为 1，会让深度 1 的 worker 没有 `task`
工具）。深度 5 的会话 `task` 工具被*移除*，派发策略被清空。主会话在深度 0，原生 `task`
工具保留，同时还有插件的 `subagent_swarm`；`subagent_swarm` 启动的编排者在深度 1，它
派出的 worker 在深度 2，所以这些 worker 仍能在深度 3 派出自己的 `mentor:default`；
`task:high` worker 可以再展开到深度 3 的 worker，它们的 mentor 在深度 4。

后果：交给深度 5 会话的东西必须能原样执行，绝不能是“再继续拆分”；深度 5 的 worker 够不到
自己的 `mentor:default`。

观察到：处于上限深度的 `task:free` 子代工具列表里没有 `task` 工具。


5. 每个子代都必须用 `yield` 交付；只剩 `yield` 时，纯文本会丢
------------------------------------------------------------
`task.structured` 为 `true`，所以每个 task 子代都有 `yield` 工具，并且必须用它
结束：`yield` 的载荷就是父会话收到的结果。这里的定义声明 `output` schema
`{ report: string }`，例外有两个：`swarm-orchestrator.md` 声明 `result`、`evidence`、
`open`，`flow-*` 定义不声明，因为 flow 文件里的每次调用都会传入自己结果的 schema。
没有 schema 时结构化运行接受任意对象，每个子代自己决定形状。非结构化运行的子代根本
没有 `yield` 工具，所以在这些定义仍要求 `yield` 时，不要关掉这个设置。

`mentor-default.md` 声明 `tools: []`，所以 `yield` 是它唯一的工具。它改用纯文本回答时观察到的
失败链：

    把完整答案写成纯文本，没有工具调用
      -> harness 注入 "Last turn had no tool call -> session idle"
      -> 被迫补发的 `yield` 什么都没带
      -> job 以 `failed (exit 1)` 结束，并报 "Subagent called yield with null data."

`agent://<id>` 里根本没有答案。因此它的 Dialogue 一节要求开场答案放进 `yield` 的载荷，
一轮绝不能只以文字结束。


6. `agent://` 和 `history://` 不是一回事
----------------------------------------
    agent://<id>            消费通道；`yield` 的载荷落在这里
    history://<id>          完整 transcript，显示它实际是怎么进行的
    agent://<id>/field      从结构化结果里取出一个字段（按路径段，如 `/items/0`）

失败的 job 可能在空 artifact 后面留下完好的 transcript（第 5 条）。调试失败的子代时先读
`history://`；只看 job 状态会被误导。


7. job id 会过期，agent id 不会
-------------------------------
job 行只在本进程内存在，结算后大约五分钟消失。之后 agent id 是唯一的把手：
`write agent://<id>`、`agent://<id>`、`history://<id>`。


8. 子代 yield 之后仍然可以联系
-----------------------------
yield 让子代进入 idle，之后进入 parked，但一条 `write agent://<id>` 消息会把它唤醒，上下文
完好；它用新的 `yield` 回答，作为一个新的 task 结果送到发送方。discussant 和 mentor 就是这样
进行多轮对话的。为继续同一话题而新派一个，会扔掉它读过的一切，还要重新付费。


9. plan mode 会悄悄改写子代
--------------------------
父会话处于 plan mode 时，子代被包装成只读：工具裁到 read/grep/glob/web_search，spawns 清空，
prewalk 清空。调试派发问题时，先确认自己不在 plan mode，否则测的是包装层而不是 agent 定义。


10. 改 agent 文件不用重启
-------------------------
每次派发前都会重新加载设置、重新发现 agent，发现范围包括插件生效期间挂上的 `internal/`
发现根，所以这里的改动在下一次派发时生效。已经在跑的子代保留它启动时的 prompt；
活着的 agent 没有热重载。


11. 名字区分大小写，先到先得
----------------------------
项目 `.omp/agents` 覆盖用户 `~/.omp/agent/agents`，自定义覆盖内置；同一目录内按文件名的
字典序读取，重名的丢弃。`Task` 和 `task` 是两个不同的 agent。


12. 一个坏定义不会拖垮其他定义
------------------------------
自定义 agent 文件的 frontmatter 出错时，记一条 warning 并跳过该文件。只有内置定义的解析
错误是致命的。所以你改坏的文件表现为“那个 agent 莫名其妙不存在”，而不是解析错误——去
~/.omp/logs 找 warning，不要指望在调用处看到失败。


13. 不要在这个目录里留非 agent 的 .md
------------------------------------
`internal/` 挂上发现范围时（见引言），这里的每个 .md 都会被当成 agent 定义候选解析。
一份普通笔记会在每次发现时产生：

    warn "Failed to read agent file"
    AgentParsingError: Failed to parse agent: Invalid agent field: .../<file>.md

观察到每次派发出现两次。按第 12 条它无害，但会成为每次派发都有的永久日志噪声。笔记一律用
.txt——非 markdown 文件从不被扫描。


14. `completionJudge: true` 让该 agent 接受完成度评判
----------------------------------------------------
`task-completion-judge` 扩展只拦截 frontmatter 声明了 `completionJudge: true`
的子代理的终止性结构化 `yield` 调用。宿主会忽略未知的 frontmatter 键，所以加这个键是
安全的。frontmatter 用 omp 自己的解析器读取：只有 `completionJudge`（或
`completion-judge`）下的 YAML 布尔 `true` 算数；加引号的 `"true"`、其他大小写的键或
解析失败的 frontmatter 都不算。没有它，子代理的 `yield` 直接放行，不做评判。仓库自带的
`task-mid`、`task-low` 声明了它；`task:high`、`task:free` 和 `task:readonly` 没有。


15. `splitCheck: true` 让该 agent 接受派发闸门的 `split` 检查
-------------------------------------------------------------
共享派发闸门的 `split` 检查只拦截 swarm 编排者（`swarm:orchestrator`）会话中经 `task` 或 `fork_task` 派发、
且 `agent` 定义文件的 frontmatter 声明了 `splitCheck: true` 的派发项。宿主会忽略未知的
frontmatter 键，所以加这个键是安全的。与第 14 条相同，只有 `splitCheck`（或
`split-check`）下的 YAML 布尔 `true` 算数。没有 `agent` 的项不做 split 检查。
仓库自带的 `task-mid`、`task-low` 声明了它；`task:high`、`task:free` 和 `task:readonly` 没有。


16. `tools` 只是起始集合；`strictTools: true` 才让它成为上限
-----------------------------------------------------------
宿主可能给子代理 `tools` 列表里没有的工具，所以只列读工具的定义本身并不只读。
`role-guard` 扩展在定义声明了 `strictTools: true` 的子代理里，拒绝 `tools` 与 `yield`
之外的每个工具调用，以及每个不是读取的 `lsp` 动作（`diagnostics`、`definition`、
`references`、`hover`、`symbols`、`type_definition`、`implementation`、`status`、
`capabilities` 之外的）。与第 14 条相同，只有 YAML 布尔 `true` 算数。仓库自带的
`task-readonly`、`mentor-default`、`discuss-steady`、`discuss-divergent` 声明了它。
隔离闸门拒绝把读者以外的 agent 派到共享工作区。以下角色算作读者：工具全是只读工具的、
声明 `readOnly: true` 的（`task-readonly.md`，以及 `flow-worker` 以外的 `flow-*` 角色，
它们保留 `bash`），以及声明 `strictTools: true` 且只有只读工具与 `lsp` 的。宿主内置的
`reviewer` 按这个标准不算读者：它保留 `bash`，隔离闸门把它当作能写入，派发它必须
用 `isolated: true`。`fork_task` 会在
副本上记录来源 agent 名称（`sourceAgent`），因此 `fork:self` 子代继承来源 agent 的
`strictTools: true` 约束，闸门也按来源 agent 的角色判定分叉。
