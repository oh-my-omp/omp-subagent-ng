# omp-subagent-ng 需求

- REQ-1 我今天突然想通了这个插件的subagent编排，你必须读所有和workflow有关的代码。以及prompt。agent的正确理解应该是把agent视作_program synthesis_、_type-directed synthesis_、_typed holes_、_proof search_。他的核心是我想要这样的结果，你给我这样的结果，这样的魔法函数，或者是我想要你这么做，所以你去这么做。flow的核心是把普通的函数调用和agent混在一起并在repl里运行，不需要预知未来。魔法函数的意思就是让agent本身尽可能贴近函数。所以flow的重点是造zip这种类似的编排符。而概念上他和_program synthesis_、_type-directed synthesis_、_typed holes_、_proof search_比较接近
  - "我想要这样的结果，你给我这样的结果": code
  - "我想要你这么做，所以你去这么做": contract
  - "flow的核心是把普通的函数调用和agent混在一起并在repl里运行": structure
  - "魔法函数的意思就是让agent本身尽可能贴近函数": contract
  - "所以flow的重点是造zip这种类似的编排符": code
- REQ-2 data Spec = Passes Checker | Meets Text | Spec :/\ Spec
  data Prop = Satisfies Snapshot Spec
  data Thm                       -- 抽象类型，无 Schema 实例
  concl   :: Thm -> Prop         -- 这条定理证明了什么
  oracles :: Thm -> [Oracle]     -- 依赖了哪些 judge、第几次尝试
  act   :: MonadAct m  => Prompt -> Snapshot -> m Snapshot
  check :: MonadRun m  => Checker -> Snapshot -> m Thm   -- ⊢ Satisfies h (Passes c)
  judge :: MonadEval m => Spec -> Snapshot -> m Thm      -- ⊢ Satisfies h s，带 oracle
  conj  :: MonadFail m => Thm -> Thm -> m Thm            -- 快照相同才能合并
  data Goal = Goal Snapshot Spec   -- 从该快照出发，找到满足 Spec 的快照
  type Tactic m = Goal -> m ([Goal], [Thm] -> m Thm)
  prove :: MonadFail m => Goal -> Tactic m -> m Thm      -- 核对 concl 与 Goal 的 Spec
  这非常LCF，而这里有一个非常巧妙的巧合，实际上snapshot是运行时的副作用，捕获他等于捕获现场，而这是只有harness才能做到的事情
  - "data Spec = Passes Checker | Meets Text | Spec :/\ Spec": theory
  - "data Prop = Satisfies Snapshot Spec": theory
  - "抽象类型，无 Schema 实例": contract
  - "依赖了哪些 judge、第几次尝试": theory, contract
  - "⊢ Satisfies h (Passes c)": contract
  - "⊢ Satisfies h s，带 oracle": contract
  - "快照相同才能合并": theory
  - "从该快照出发，找到满足 Spec 的快照": theory
  - "核对 concl 与 Goal 的 Spec": theory, contract
  - "捕获他等于捕获现场，而这是只有harness才能做到的事情": structure
- REQ-3 snapshot你的理解有很大的问题。绝大多数人类，以及ai，都会把snapshot看作fs的快照，实际上这是一个非常错误的理解，snapshot实际上是tool call的快照，由谁接触fs乃至os，那都是tool call实现的，我反问你一个问题，影响llm推理的是context，context我爱咋写咋写，现在我在context里填充文件A被修改了，本机没被修改，这影响LLM认为文件A被修改了吗？不影响。而thm是哪个范围内的证明？thm证明的是ai的范围，不是现实世界，harness无法捕获整个现实世界，他只有自身圈地自萌的一小部分，tool call返回了A改了，实际A被其他人动了，harness既不能，也没办法捕获A的快照和A的值一致，thm可以对证明分级，系统内和系统外，系统外靠外挂另一个对账thm merge来拔高证明等级。
  - "snapshot实际上是tool call的快照": theory
  - "thm证明的是ai的范围，不是现实世界": theory
  - "thm可以对证明分级，系统内和系统外，系统外靠外挂另一个对账thm merge来拔高证明等级": theory, contract
- REQ-4 实际上，omp的类型系统做不到，但是他的基础设施存在，那就是，所谓的外部通知，实际上很大一部分是一种thm，他们可以被merge。
  - "所谓的外部通知，实际上很大一部分是一种thm，他们可以被merge": theory, contract
- REQ-5 3，且不强制要求PATH采集，这不应该纳入观察范围，为什么要选一个很容易变化的值来做观察目标？这在没必要的时候是纯粹的噪音
  - "不强制要求PATH采集，这不应该纳入观察范围": theory
- REQ-6 加入 Regressed
  - all: theory, contract
- REQ-7 我需要subagent ng和todo ng有一定程度的联动，核心是子agent的todo 超时主动向上一层通知
  - "子agent的todo 超时主动向上一层通知": structure, code
- REQ-8 主动暴露自己直属的subagent的超时事件，不仅子代理自身有所反应，上层也有所反应，并且todo需要记录他所在的context的行数（context视作一条一行，这是比喻），所以想知道某一段todo发生了什么可以知道索引直接搜索对应范围的session记录，程序帮助agent提前知道索引。而这个索引需要能和session sql工具能对上。
  - "主动暴露自己直属的subagent的超时事件，不仅子代理自身有所反应，上层也有所反应": code
  - "想知道某一段todo发生了什么可以知道索引直接搜索对应范围的session记录，程序帮助agent提前知道索引": code
- REQ-9 只上报一层
  - all: code
