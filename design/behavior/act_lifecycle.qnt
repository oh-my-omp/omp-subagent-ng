// 标题：推进生命周期与目标范围收束
// 担心：一次推进在它所属的目标范围结束之后才回来，或子会话中途丢失，结束截面却登记进别的范围成为候选，
// 或者它占用的隔离工作区既不属于在途推进、也不属于打开范围的候选而被遗留（热点 #126/#109 晚到回执唤醒已停编排者，#57 cell 中断取消子代理）。
// 盒子：编排者 orchestrator、子会话 child、宿主环境 host，契约盒子 plugin_runtime_kernel；
// 推进顺接为 spawnRun → land（或 loseChild → reapRun），候选再经 checkCandidate → closeScope 收束，范围也可被 dropScope 放弃；
// 每一步从线上取值、调用内核端口；隔离工作区是宿主持有的线，随端口结果创建或移除。
module act_lifecycle {
  import contract.* from "../.gen/contract"
  import Vdm.* from "../.gen/contract"
  import plugin_runtime_kernel as Kern from "../.gen/contract"
  import Lcf as Lcf from "../.gen/contract"

  pure val ROOTS = Set("a0", "b0")
  pure val ROOT_TREE = "w0"
  pure val SCOPES = Set("g1", "g2", "g3")
  pure val RUNS = Set("r1", "r2")
  pure val SNAPS = Set("s1", "s2", "s3")
  pure val TREES = Set("w1", "w2")
  pure val THMS = Set("t1", "t2", "t3")
  pure val WRITES = Set(Set(), Set("p1"))
  pure val VERIFY = "c1"
  pure val GOAL_SPEC = Set(Lcf::Atom_Passes({ checker: VERIFY }))

  var kern: Kern::Kernel // 证明器
  var live: Set[Kern::RunId] // 仍在运行的子会话
  var wtRun: Set[Kern::RunId] // 在途推进占用的隔离工作区
  var wtSnap: Set[Lcf::Snapshot] // 候选截面保留的隔离工作区
  var lastCall: Call

  pure def without(m: str -> a, k: str): str -> a = m.keys().exclude(Set(k)).mapBy(j => m.get(j))
  pure def keepOthers(m: Lcf::Snapshot -> Kern::ScopeId, g: Kern::ScopeId): Lcf::Snapshot -> Kern::ScopeId =
    m.keys().filter(x => m.get(x) != g).mapBy(x => m.get(x))
  def heldBy(g: Kern::ScopeId): Set[Lcf::Snapshot] = kern.candidates.keys().filter(x => kern.candidates.get(x) == g)

  // ---------- 证明器的反馈线按 VDM post 前进 ----------
  pure def kernAfter(s: Kern::Kernel, call: Call): Kern::Kernel = match call {
    | plugin_runtime_kernel(op) => match op {
        | openGoal(a) => { ...s,
            scopes: s.scopes.put(a.result, { origin: a.origin, spec: a.sp }),
            traj: { ...s.traj, tree: s.traj.tree.put(a.origin, a.w) } }
        | spawn(a) => { ...s, runs: s.runs.put(a.result, { scope: a.sc, origin: a.s }) }
        | settle(a) => match a.result {
            | Settle_Result_Snapshot(x) => { ...s,
                runs: without(s.runs, a.rid),
                traj: { parent: s.traj.parent.put(a.l.snapshot, s.runs.get(a.rid).origin),
                        tree: s.traj.tree.put(a.l.snapshot, a.l.tree),
                        writes: s.traj.writes.put(a.l.snapshot, a.l.writes) },
                candidates: s.candidates.put(a.l.snapshot, s.runs.get(a.rid).scope) }
            | Settle_Result_Dropped(_) => { ...s, runs: without(s.runs, a.rid) }
          }
        | abandon(a) => { ...s, runs: without(s.runs, a.rid) }
        | check(a) => match a.result {
            | Check_Result_ThmId(t) => { ...s,
                thms: s.thms.put(t, { concl: { subject: a.s, spec: Set(Lcf::Atom_Passes({ checker: a.c })) }, oracles: Set() }) }
            | Check_Result_Failed(_) => s
          }
        | closeGoal(a) => { ...s, scopes: without(s.scopes, a.sc), ended: s.ended.union(Set(a.sc)),
            candidates: keepOthers(s.candidates, a.sc) }
        | dropGoal(a) => { ...s, scopes: without(s.scopes, a.sc), ended: s.ended.union(Set(a.sc)),
            candidates: keepOthers(s.candidates, a.sc) }
        | _ => s
      }
    | _ => s
  }

  action commit(call: Call): bool = all {
    lastCall' = call,
    kern' = kernAfter(kern, call),
  }

  action init = all {
    kern' = Kern::initial,
    live' = Set(),
    wtRun' = Set(),
    wtSnap' = Set(),
    lastCall' = NoCall,
  }

  // ---------- 编排者 ----------
  // 打开目标：从父会话的一个截面出发打开目标范围。
  action openScope(o: Lcf::Snapshot, g: Kern::ScopeId): bool = all {
    not(o.in(kern.traj.parent.keys())),
    not(o.in(kern.traj.tree.keys())) or kern.traj.tree.get(o) == ROOT_TREE,
    not(g.in(kern.scopes.keys())),
    not(g.in(kern.ended)),
    live' = live, wtRun' = wtRun, wtSnap' = wtSnap,
    commit(plugin_runtime_kernel(Kern::openGoal({ origin: o, sp: GOAL_SPEC, w: ROOT_TREE, result: g }))),
  }

  // 发起推进：在打开的范围里从可达截面派发子会话，宿主为它建隔离工作区。
  action spawnRun(g: Kern::ScopeId, s: Lcf::Snapshot, r: Kern::RunId): bool = all {
    g.in(kern.scopes.keys()),
    s.in(kern.traj.tree.keys()),
    Lcf::descends(kern.traj, kern.scopes.get(g).origin, s),
    not(r.in(kern.runs.keys())),
    live' = live.union(Set(r)),
    wtRun' = wtRun.union(Set(r)),
    wtSnap' = wtSnap,
    commit(plugin_runtime_kernel(Kern::spawn({ sc: g, s: s, result: r }))),
  }

  // 检查候选：在候选截面的工作区跑验证命令，通过与否由命令决定。
  action checkCandidate(s: Lcf::Snapshot, t: Kern::ThmId, pass: bool): bool = all {
    s.in(kern.candidates.keys()),
    not(t.in(kern.thms.keys())),
    val res = if (pass) Kern::Check_Result_ThmId(t) else Kern::Check_Result_Failed(Kern::Failed_Failed)
    all {
      live' = live, wtRun' = wtRun, wtSnap' = wtSnap,
      commit(plugin_runtime_kernel(Kern::check({ c: VERIFY, s: s, result: res }))),
    }
  }

  // 结束目标：定理覆盖目标规约时结束范围，宿主移除该范围候选保留的工作区。
  action closeScope(g: Kern::ScopeId, t: Kern::ThmId): bool = all {
    g.in(kern.scopes.keys()),
    t.in(kern.thms.keys()),
    Lcf::closes(kern.scopes.get(g), kern.thms.get(t), kern.traj),
    live' = live, wtRun' = wtRun,
    wtSnap' = wtSnap.exclude(heldBy(g)),
    commit(plugin_runtime_kernel(Kern::closeGoal({ sc: g, t: t, result: t }))),
  }

  // 放弃目标：结束范围，宿主移除该范围候选保留的工作区。
  action dropScope(g: Kern::ScopeId): bool = all {
    g.in(kern.scopes.keys()),
    live' = live, wtRun' = wtRun,
    wtSnap' = wtSnap.exclude(heldBy(g)),
    commit(plugin_runtime_kernel(Kern::dropGoal({ sc: g }))),
  }

  // 收回推进：子会话已不在运行时撤下在途推进，宿主移除它的工作区。
  action reapRun(r: Kern::RunId): bool = all {
    r.in(kern.runs.keys()),
    not(r.in(live)),
    live' = live,
    wtRun' = wtRun.exclude(Set(r)),
    wtSnap' = wtSnap,
    commit(plugin_runtime_kernel(Kern::abandon({ rid: r }))),
  }

  // ---------- 子会话 ----------
  // 推进落地：子会话结束并交回结束截面；范围仍打开时工作区转为候选保留，范围已结束时宿主移除工作区。
  action land(r: Kern::RunId, s: Lcf::Snapshot, w: Lcf::Tree, ws: Set[Lcf::Path]): bool = all {
    r.in(live),
    not(s.in(kern.traj.tree.keys())),
    val open = kern.runs.get(r).scope.in(kern.scopes.keys())
    val res = if (open) Kern::Settle_Result_Snapshot(s) else Kern::Settle_Result_Dropped(Kern::Dropped_Dropped)
    all {
      live' = live.exclude(Set(r)),
      wtRun' = wtRun.exclude(Set(r)),
      wtSnap' = if (open) wtSnap.union(Set(s)) else wtSnap,
      commit(plugin_runtime_kernel(Kern::settle({ rid: r, l: { snapshot: s, tree: w, writes: ws }, result: res }))),
    }
  }

  // ---------- 宿主环境 ----------
  // 子会话丢失：cell 中断或宿主终止让子会话停下，没有交回结束截面，工作区仍在。
  action loseChild(r: Kern::RunId): bool = all {
    r.in(live),
    live' = live.exclude(Set(r)),
    wtRun' = wtRun, wtSnap' = wtSnap,
    commit(NoCall),
  }

  // ---------- 参与者 ----------
  // 编排者
  pure val participant_orchestrator = Set("openScope", "spawnRun", "checkCandidate", "closeScope", "dropScope", "reapRun")
  // 子会话
  pure val participant_child = Set("land")
  // 宿主环境
  pure val participant_host = Set("loseChild")

  action step = {
    nondet o = ROOTS.oneOf()
    nondet g = SCOPES.oneOf()
    nondet r = RUNS.oneOf()
    nondet s = SNAPS.oneOf()
    nondet from = kern.traj.tree.keys().union(Set("none")).oneOf()
    nondet w = TREES.oneOf()
    nondet ws = WRITES.oneOf()
    nondet t = THMS.oneOf()
    nondet pass = Set(true, false).oneOf()
    any {
      openScope(o, g), spawnRun(g, from, r), checkCandidate(from, t, pass),
      closeScope(g, t), dropScope(g), reapRun(r),
      land(r, s, w, ws), loseChild(r),
    }
  }

  // ---------- 性质 ----------
  // 候选只来自本范围：每个候选截面都从它所属范围的起点可达。
  val candidatesFromOwnScope = kern.candidates.keys().forall(x =>
    Lcf::descends(kern.traj, kern.scopes.get(kern.candidates.get(x)).origin, x))
  // 无遗留工作区：每个隔离工作区都属于在途推进或打开范围的候选。
  val noOrphanWorktree = wtRun.subseteq(kern.runs.keys()) and wtSnap.subseteq(kern.candidates.keys())
  val safety = candidatesFromOwnScope and noOrphanWorktree

  // ---------- 覆盖目标 ----------
  // 晚到落地：推进回来时所属范围已经结束，结束截面被丢弃。
  val witnessLateLanding = match lastCall {
    | plugin_runtime_kernel(op) => match op {
        | settle(a) => a.result == Kern::Settle_Result_Dropped(Kern::Dropped_Dropped)
        | _ => false
      }
    | _ => false
  }
  pure val maxSteps_witnessLateLanding = 30
  // 丢失后收回：子会话丢失后，编排者撤下它的在途推进。
  val witnessReaped = match lastCall {
    | plugin_runtime_kernel(op) => match op {
        | abandon(_) => true
        | _ => false
      }
    | _ => false
  }
  pure val maxSteps_witnessReaped = 30
  // 候选保留工作区：落地的结束截面成为候选并保留工作区。
  val witnessCandidateHeld = wtSnap.size() > 0
  // 候选收束：检查通过的候选让目标结束，范围放下全部候选。
  val witnessClosed = match lastCall {
    | plugin_runtime_kernel(op) => match op {
        | closeGoal(_) => true
        | _ => false
      }
    | _ => false
  }
  pure val maxSteps_witnessClosed = 40
}
