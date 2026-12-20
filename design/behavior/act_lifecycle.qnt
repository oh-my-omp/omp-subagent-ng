// 标题：推进生命周期与隔离目录收束
// 担心：推进在所属范围结束后才回来、子会话中途丢失或编排进程崩溃时，宿主的隔离目录被提前移除，
// 让仍在运行的子会话或仍被范围持有的候选截面失去工作区（热点 #126/#109 晚到回执唤醒已停编排者，#57 cell 中断取消子代理，#124/#107 保活期无法停止）。
// 盒子：编排者 orchestrator、宿主 host、子会话 child、崩溃环境 crashEnv，契约盒子 plugin_runtime_kernel；
// 推进顺接为 spawnRun → startChild → land（或 loseChild → reapRun），候选经 checkCandidate → closeScope 收束，范围也可被 dropScope 放弃；
// 编排进程把待启动的推进与待移除的目录放进进程内的线，宿主取走执行；崩溃清空这两条线，宿主按归属 sweep 回收孤儿目录。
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
  pure val DIRS = Set("d1", "d2", "d3")
  pure val TREES = Set("w1", "w2")
  pure val THMS = Set("t1", "t2", "t3")
  pure val WRITES = Set(Set(), Set("p1"))
  pure val VERIFY = "c1"
  pure val GOAL_SPEC = Set(Lcf::Atom_Passes({ checker: VERIFY }))

  var kern: Kern::Kernel // 证明器
  var epoch: int // 编排进程运行代次
  var toStart: Set[Kern::RunId] // 待启动的推进（编排进程内，崩溃清空）
  var toRelease: Set[str] // 待移除的隔离目录（编排进程内，崩溃清空）
  var live: Set[Kern::RunId] // 仍在运行的子会话
  var dirs: str -> str // 宿主的隔离目录及其归属（推进或候选截面）
  var lastCall: Call

  pure def without(m: str -> a, k: str): str -> a = m.keys().exclude(Set(k)).mapBy(j => m.get(j))
  pure def keepOthers(m: Lcf::Snapshot -> Kern::ScopeId, g: Kern::ScopeId): Lcf::Snapshot -> Kern::ScopeId =
    m.keys().filter(x => m.get(x) != g).mapBy(x => m.get(x))
  def heldBy(g: Kern::ScopeId): Set[Lcf::Snapshot] = kern.candidates.keys().filter(x => kern.candidates.get(x) == g)
  def dirsOf(owners: Set[str]): Set[str] = dirs.keys().filter(d => dirs.get(d).in(owners))
  def owned(d: str): bool =
    val o = dirs.get(d)
    o.in(kern.runs.keys()) or o.in(kern.candidates.keys()) or o.in(live)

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
    epoch' = 0,
    toStart' = Set(),
    toRelease' = Set(),
    live' = Set(),
    dirs' = Map(),
    lastCall' = NoCall,
  }

  // ---------- 编排者 ----------
  // 打开目标：从父会话的一个截面出发打开一个新范围。
  action openScope(o: Lcf::Snapshot, g: Kern::ScopeId): bool = all {
    not(o.in(kern.traj.tree.keys())) or kern.traj.tree.get(o) == ROOT_TREE,
    not(g.in(kern.scopes.keys())),
    not(g.in(kern.ended)),
    epoch' = epoch, toStart' = toStart, toRelease' = toRelease, live' = live, dirs' = dirs,
    commit(plugin_runtime_kernel(Kern::openGoal({ origin: o, sp: GOAL_SPEC, w: ROOT_TREE, result: g }))),
  }

  // 发起推进：从范围起点或本范围的候选出发登记推进，交给宿主启动。
  action spawnRun(g: Kern::ScopeId, s: Lcf::Snapshot, r: Kern::RunId): bool = all {
    g.in(kern.scopes.keys()),
    s == kern.scopes.get(g).origin or (s.in(kern.candidates.keys()) and kern.candidates.get(s) == g),
    not(r.in(kern.runs.keys())),
    toStart' = toStart.union(Set(r)),
    epoch' = epoch, toRelease' = toRelease, live' = live, dirs' = dirs,
    commit(plugin_runtime_kernel(Kern::spawn({ sc: g, s: s, result: r }))),
  }

  // 检查候选：在候选截面的工作区跑验证命令，通过与否由命令决定。
  action checkCandidate(s: Lcf::Snapshot, t: Kern::ThmId, pass: bool): bool = all {
    s.in(kern.candidates.keys()),
    not(pass) or not(t.in(kern.thms.keys())),
    val res = if (pass) Kern::Check_Result_ThmId(t) else Kern::Check_Result_Failed(Kern::Failed_Failed)
    all {
      epoch' = epoch, toStart' = toStart, toRelease' = toRelease, live' = live, dirs' = dirs,
      commit(plugin_runtime_kernel(Kern::check({ c: VERIFY, s: s, result: res }))),
    }
  }

  // 结束目标：定理覆盖目标规约时结束范围，把该范围候选的目录排进待移除。
  action closeScope(g: Kern::ScopeId, t: Kern::ThmId): bool = all {
    g.in(kern.scopes.keys()),
    t.in(kern.thms.keys()),
    Lcf::closes(kern.scopes.get(g), kern.thms.get(t), kern.traj),
    toRelease' = toRelease.union(dirsOf(heldBy(g))),
    epoch' = epoch, toStart' = toStart, live' = live, dirs' = dirs,
    commit(plugin_runtime_kernel(Kern::closeGoal({ sc: g, t: t }))),
  }

  // 放弃目标：结束范围，把该范围候选的目录排进待移除。
  action dropScope(g: Kern::ScopeId): bool = all {
    g.in(kern.scopes.keys()),
    toRelease' = toRelease.union(dirsOf(heldBy(g))),
    epoch' = epoch, toStart' = toStart, live' = live, dirs' = dirs,
    commit(plugin_runtime_kernel(Kern::dropGoal({ sc: g }))),
  }

  // 收回推进：推进没有在运行的子会话、也不在待启动线上时撤下它，把它的目录排进待移除。
  action reapRun(r: Kern::RunId): bool = all {
    r.in(kern.runs.keys()),
    not(r.in(live)),
    not(r.in(toStart)),
    toRelease' = toRelease.union(dirsOf(Set(r))),
    epoch' = epoch, toStart' = toStart, live' = live, dirs' = dirs,
    commit(plugin_runtime_kernel(Kern::abandon({ rid: r }))),
  }

  // ---------- 宿主 ----------
  // 启动子会话：取走待启动的推进，建一个归它所有的隔离目录。
  action startChild(r: Kern::RunId, d: str): bool = all {
    r.in(toStart),
    r.in(kern.runs.keys()),
    not(d.in(dirs.keys())),
    toStart' = toStart.exclude(Set(r)),
    live' = live.union(Set(r)),
    dirs' = dirs.put(d, r),
    epoch' = epoch, toRelease' = toRelease,
    commit(NoCall),
  }

  // 移除目录：取走待移除的目录并删掉它。
  action releaseDir(d: str): bool = all {
    d.in(toRelease),
    toRelease' = toRelease.exclude(Set(d)),
    dirs' = without(dirs, d),
    epoch' = epoch, toStart' = toStart, live' = live,
    commit(NoCall),
  }

  // 回收孤儿目录：目录的归属既不是在途推进、也不是候选截面、也不是运行中的子会话时删掉它。
  action sweep(d: str): bool = all {
    d.in(dirs.keys()),
    not(owned(d)),
    dirs' = without(dirs, d),
    epoch' = epoch, toStart' = toStart, toRelease' = toRelease, live' = live,
    commit(NoCall),
  }

  // 子会话丢失：cell 中断或宿主终止让子会话停下，没有交回结束截面，目录仍在。
  action loseChild(r: Kern::RunId): bool = all {
    r.in(live),
    live' = live.exclude(Set(r)),
    epoch' = epoch, toStart' = toStart, toRelease' = toRelease, dirs' = dirs,
    commit(NoCall),
  }

  // ---------- 子会话 ----------
  // 推进落地：交回结束截面；范围仍打开时目录改归候选截面保留，范围已结束时排进待移除。
  action land(r: Kern::RunId, s: Lcf::Snapshot, w: Lcf::Tree, ws: Set[Lcf::Path]): bool = all {
    r.in(live),
    not(s.in(kern.traj.tree.keys())),
    val open = kern.runs.get(r).scope.in(kern.scopes.keys())
    val res = if (open) Kern::Settle_Result_Snapshot(s) else Kern::Settle_Result_Dropped(Kern::Dropped_Dropped)
    val mine = dirsOf(Set(r))
    all {
      live' = live.exclude(Set(r)),
      dirs' = if (open) dirs.keys().mapBy(d => if (d.in(mine)) s else dirs.get(d)) else dirs,
      toRelease' = if (open) toRelease else toRelease.union(mine),
      epoch' = epoch, toStart' = toStart,
      commit(plugin_runtime_kernel(Kern::settle({ rid: r, l: { snapshot: s, tree: w, writes: ws }, result: res }))),
    }
  }

  // ---------- 崩溃环境 ----------
  // 编排进程崩溃重启：进程内的待启动线与待移除队列清空，证明器状态、子会话与目录保留。
  action crash: bool = all {
    epoch' = epoch + 1,
    toStart' = Set(),
    toRelease' = Set(),
    live' = live, dirs' = dirs,
    commit(NoCall),
  }

  // ---------- 参与者 ----------
  // 编排者
  pure val participant_orchestrator = Set("openScope", "spawnRun", "checkCandidate", "closeScope", "dropScope", "reapRun")
  val run_orchestrator = epoch
  // 宿主
  pure val participant_host = Set("startChild", "releaseDir", "sweep", "loseChild")
  // 子会话
  pure val participant_child = Set("land")
  // 崩溃环境
  pure val participant_crashEnv = Set("crash")

  action step = {
    nondet o = ROOTS.oneOf()
    nondet g = SCOPES.oneOf()
    nondet r = RUNS.oneOf()
    nondet s = SNAPS.oneOf()
    nondet from = kern.traj.tree.keys().union(Set("none")).oneOf()
    nondet d = DIRS.oneOf()
    nondet w = TREES.oneOf()
    nondet ws = WRITES.oneOf()
    nondet t = THMS.oneOf()
    nondet pass = Set(true, false).oneOf()
    nondet roll = 1.to(8).oneOf()
    any {
      openScope(o, g), spawnRun(g, from, r), checkCandidate(from, t, pass),
      closeScope(g, t), dropScope(g), reapRun(r),
      startChild(r, d), releaseDir(d), sweep(d), loseChild(r),
      land(r, s, w, ws),
      all { roll == 1, epoch < 2, crash },
    }
  }

  // ---------- 性质 ----------
  // 运行中的子会话有目录：每个仍在运行的子会话都还有归它所有的隔离目录。
  val liveChildHasDir = live.forall(x => dirs.keys().exists(d => dirs.get(d) == x))
  // 候选截面有目录：每个被打开范围持有的候选截面都还有归它所有的隔离目录。
  val candidateHasDir = kern.candidates.keys().forall(x => dirs.keys().exists(d => dirs.get(d) == x))
  val safety = liveChildHasDir and candidateHasDir

  // ---------- 覆盖目标 ----------
  // 晚到落地：推进回来时所属范围已经结束，结束截面被丢弃、目录排进待移除。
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
  // 崩溃留下孤儿目录：编排进程崩溃后，有目录不再归任何在途推进、候选或运行中的子会话，也不在待移除队列里。
  val witnessOrphanAfterCrash = epoch > 0 and dirs.keys().exists(d => not(owned(d)) and not(d.in(toRelease)))
  pure val maxSteps_witnessOrphanAfterCrash = 40
  // 候选保留目录：落地的结束截面成为候选并保留目录。
  val witnessCandidateHeld = kern.candidates.keys().size() > 0
  pure val maxSteps_witnessCandidateHeld = 20
  // 放弃持有候选的范围：范围被放弃时，它持有的候选目录排进待移除。
  val witnessDroppedHeld = match lastCall {
    | plugin_runtime_kernel(op) => match op {
        | dropGoal(_) => toRelease.size() > 0
        | _ => false
      }
    | _ => false
  }
  pure val maxSteps_witnessDroppedHeld = 40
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
