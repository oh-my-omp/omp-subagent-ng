// 标题：推进生命周期与隔离目录收束
// 担心：推进在所属范围结束后才回来、子会话中途停下或 omp 进程崩溃时，隔离目录被提前移除，
// 让仍在运行的子会话、尚未送达的回执、仍有工作区的截面（候选或打开范围的起点）或待启动推进的出发截面失去工作区（热点 #126/#109 晚到回执唤醒已停编排者，#57 cell 中断取消子代理，#124/#107 保活期无法停止）。
// 盒子：编排者 orchestrator、宿主 host、子会话 child、崩溃环境 crashEnv，契约盒子 plugin_runtime_kernel；
// 推进顺接为 spawnRun → startChild → handBack → deliver（或 exitChild → reapRun），候选经 checkCandidate → closeScope 收束，范围也可被 dropScope 放弃；
// 范围可以从父会话截面打开，也可以从已落地的截面打开；已落地截面的工作区就是产生它的推进的目录，范围起点因此也持有目录。
// 截面由哪次推进交回，由证明内核在落地时记下（landedBy），编排者据此把截面对到目录，崩溃后照旧。
// 子会话交回结束截面后就停下，回执由宿主在进程内送到证明内核，可能晚于子会话停下；回执送达前，目录由回执持有。
// 候选要合并进别处时，由范围仍打开时从候选出发的推进完成，范围结束之后不再读候选的目录。
// 不再被运行中的子会话、未送达的回执、仍有工作区的截面或待启动推进的出发截面持有的目录，统一由编排者的 releaseRun 排进待移除，宿主的 releaseDir 删掉它。
// 范围结束后仍在待启动线上的推进照常启动，它的出发截面的目录保留到启动为止；落地时范围已结束，结束截面被丢弃。
// 宿主按推进标识命名隔离目录，并记下建它的进程；契约保证推进标识从不复用，所以目录名不会被另一推进再用。
// 编排者、证明内核、宿主的派发与子会话都在同一个 omp 进程内：崩溃时子会话一起结束，待启动请求、未送达的回执与待移除请求一并丢失；证明内核状态以会话文件为权威，崩溃后照旧，磁盘上的目录也还在。重启后没有运行中的子会话，编排者把无人持有的目录排进待移除。
module act_lifecycle {
  import contract.* from "../.gen/contract"
  import Vdm.* from "../.gen/contract"
  import plugin_runtime_kernel as Kern from "../.gen/contract"
  import Lcf as Lcf from "../.gen/contract"

  pure val ROOTS = Set("a0", "b0")
  pure val ROOT_TREE = "w0"
  pure val SCOPES = Set("g1", "g2", "g3")
  pure val RUNS = Set("r1", "r2", "r3")
  pure val SNAPS = Set("s1", "s2", "s3")
  pure val TREES = Set("w1")
  pure val THMS = Set("t1", "t2")
  pure val WRITES = Set(Set("p1"))
  pure val VERIFY = "c1"
  pure val GOAL_SPEC = Set(Lcf::Atom_Passes({ checker: VERIFY }))

  var kern: Kern::Kernel // 证明内核
  var epoch: int // omp 进程运行代次
  var toStart: Set[Kern::RunId] // 待启动的推进（进程内，崩溃清空）
  var toRelease: Set[Kern::RunId] // 待移除的隔离目录，以推进标识命名（进程内，崩溃清空）
  var live: Set[Kern::RunId] // 仍在运行的子会话
  var receipts: Kern::RunId -> Kern::Landing // 子会话已交回、尚未送达证明内核的回执（进程内，崩溃清空）
  var dirs: Kern::RunId -> int // 宿主的隔离目录，以推进标识命名，值为建目录时的进程代次
  var lastCall: Call

  pure def without(m: str -> a, k: str): str -> a = m.keys().exclude(Set(k)).mapBy(j => m.get(j))
  pure def keepOthers(m: Lcf::Snapshot -> Kern::ScopeId, g: Kern::ScopeId): Lcf::Snapshot -> Kern::ScopeId =
    m.keys().filter(x => m.get(x) != g).mapBy(x => m.get(x))
  def landedFrom(s: Lcf::Snapshot, r: Kern::RunId): bool = s.in(kern.landedBy.keys()) and kern.landedBy.get(s) == r
  def pendingOrigin(s: Lcf::Snapshot): bool = toStart.exists(x => x.in(kern.runs.keys()) and kern.runs.get(x).origin == s)
  def needsDir(s: Lcf::Snapshot): bool =
    s.in(kern.traj.parent.keys()) and (Kern::held(kern.scopes, kern.candidates, s) or pendingOrigin(s))
  def owned(r: Kern::RunId): bool =
    r.in(live) or r.in(receipts.keys()) or kern.landedBy.keys().exists(s => landedFrom(s, r) and needsDir(s))
  def snapshotTaken(s: Lcf::Snapshot): bool =
    s.in(kern.traj.tree.keys()) or receipts.keys().exists(x => receipts.get(x).snapshot == s)

  // ---------- 证明内核的反馈线按 VDM post 前进 ----------
  pure def kernAfter(s: Kern::Kernel, call: Call): Kern::Kernel = match call {
    | plugin_runtime_kernel(op) => match op {
        | openGoal(a) => { ...s,
            scopes: s.scopes.put(a.result, a.g),
            traj: { ...s.traj, tree: s.traj.tree.put(a.g.origin, a.w) } }
        | spawn(a) => { ...s, runs: s.runs.put(a.result, { scope: a.sc, origin: a.s }) }
        | settle(a) => match a.result {
            | Settle_Result_Snapshot(x) => { ...s,
                runs: without(s.runs, a.rid),
                retired: s.retired.union(Set(a.rid)),
                traj: { parent: s.traj.parent.put(a.l.snapshot, s.runs.get(a.rid).origin),
                        tree: s.traj.tree.put(a.l.snapshot, a.l.tree),
                        writes: s.traj.writes.put(a.l.snapshot, a.l.writes) },
                candidates: s.candidates.put(a.l.snapshot, s.runs.get(a.rid).scope),
                landedBy: s.landedBy.put(a.l.snapshot, a.rid) }
            | Settle_Result_Dropped(_) => { ...s, runs: without(s.runs, a.rid), retired: s.retired.union(Set(a.rid)) }
          }
        | abandon(a) => { ...s, runs: without(s.runs, a.rid), retired: s.retired.union(Set(a.rid)) }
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
    receipts' = Map(),
    dirs' = Map(),
    lastCall' = NoCall,
  }

  // ---------- 编排者 ----------
  // 打开目标：从父会话的一个截面，或从目录仍在且未排进待移除的已落地截面出发，打开一个新范围。
  action openScope(o: Lcf::Snapshot, g: Kern::ScopeId): bool = {
    val landed = o.in(kern.traj.parent.keys())
    all {
      if (landed) kern.landedBy.get(o).in(dirs.keys()) and not(kern.landedBy.get(o).in(toRelease))
      else o.in(ROOTS) and (not(o.in(kern.traj.tree.keys())) or kern.traj.tree.get(o) == ROOT_TREE),
      not(g.in(kern.scopes.keys())),
      not(g.in(kern.ended)),
      epoch' = epoch, toStart' = toStart, toRelease' = toRelease, live' = live, receipts' = receipts, dirs' = dirs,
      commit(plugin_runtime_kernel(Kern::openGoal({
        g: { origin: o, spec: GOAL_SPEC },
        w: if (landed) kern.traj.tree.get(o) else ROOT_TREE,
        result: g }))),
    }
  }

  // 发起推进：从范围起点或本范围的候选出发登记一个从未用过的推进，交给宿主启动。
  action spawnRun(g: Kern::ScopeId, s: Lcf::Snapshot, r: Kern::RunId): bool = all {
    g.in(kern.scopes.keys()),
    s == kern.scopes.get(g).origin or (s.in(kern.candidates.keys()) and kern.candidates.get(s) == g),
    not(r.in(kern.runs.keys())),
    not(r.in(kern.retired)),
    toStart' = toStart.union(Set(r)),
    epoch' = epoch, toRelease' = toRelease, live' = live, receipts' = receipts, dirs' = dirs,
    commit(plugin_runtime_kernel(Kern::spawn({ sc: g, s: s, result: r }))),
  }

  // 检查候选：在候选截面的工作区跑验证命令，通过与否由命令决定。
  action checkCandidate(s: Lcf::Snapshot, t: Kern::ThmId, pass: bool): bool = all {
    s.in(kern.candidates.keys()),
    not(pass) or not(t.in(kern.thms.keys())),
    val res = if (pass) Kern::Check_Result_ThmId(t) else Kern::Check_Result_Failed(Kern::Failed_Failed)
    all {
      epoch' = epoch, toStart' = toStart, toRelease' = toRelease, live' = live, receipts' = receipts, dirs' = dirs,
      commit(plugin_runtime_kernel(Kern::check({ c: VERIFY, s: s, result: res }))),
    }
  }

  // 结束目标：定理覆盖目标规约时结束范围，范围放下它的全部候选。
  action closeScope(g: Kern::ScopeId, t: Kern::ThmId): bool = all {
    g.in(kern.scopes.keys()),
    t.in(kern.thms.keys()),
    Lcf::closes(kern.scopes.get(g), kern.thms.get(t), kern.traj),
    epoch' = epoch, toStart' = toStart, toRelease' = toRelease, live' = live, receipts' = receipts, dirs' = dirs,
    commit(plugin_runtime_kernel(Kern::closeGoal({ sc: g, t: t }))),
  }

  // 放弃目标：结束范围，范围放下它的全部候选。
  action dropScope(g: Kern::ScopeId): bool = all {
    g.in(kern.scopes.keys()),
    epoch' = epoch, toStart' = toStart, toRelease' = toRelease, live' = live, receipts' = receipts, dirs' = dirs,
    commit(plugin_runtime_kernel(Kern::dropGoal({ sc: g }))),
  }

  // 收回推进：推进没有运行中的子会话、没有未送达的回执、也不在待启动线上时撤下它。
  action reapRun(r: Kern::RunId): bool = all {
    r.in(kern.runs.keys()),
    not(r.in(live)),
    not(r.in(receipts.keys())),
    not(r.in(toStart)),
    epoch' = epoch, toStart' = toStart, toRelease' = toRelease, live' = live, receipts' = receipts, dirs' = dirs,
    commit(plugin_runtime_kernel(Kern::abandon({ rid: r }))),
  }

  // 释放目录：目录不再被运行中的子会话、未送达的回执、候选、打开范围的起点或待启动推进的出发截面持有时，排进待移除。
  action releaseRun(r: Kern::RunId): bool = all {
    r.in(dirs.keys()),
    not(owned(r)),
    not(r.in(toRelease)),
    toRelease' = toRelease.union(Set(r)),
    epoch' = epoch, toStart' = toStart, live' = live, receipts' = receipts, dirs' = dirs,
    commit(NoCall),
  }

  // ---------- 宿主 ----------
  // 启动子会话：取走待启动的推进，建一个以推进标识命名的隔离目录。
  action startChild(r: Kern::RunId): bool = all {
    r.in(toStart),
    not(r.in(dirs.keys())),
    toStart' = toStart.exclude(Set(r)),
    live' = live.union(Set(r)),
    dirs' = dirs.put(r, epoch),
    epoch' = epoch, toRelease' = toRelease, receipts' = receipts,
    commit(NoCall),
  }

  // 子会话停下：被 cell 中断或宿主终止，没有交回结束截面；目录仍在。
  action exitChild(r: Kern::RunId): bool = all {
    r.in(live),
    live' = live.exclude(Set(r)),
    epoch' = epoch, toStart' = toStart, toRelease' = toRelease, receipts' = receipts, dirs' = dirs,
    commit(NoCall),
  }

  // 送达回执：把子会话交回的结束截面送到证明内核，证明内核决定它成为候选还是被丢弃。
  action deliver(r: Kern::RunId): bool = all {
    r.in(receipts.keys()),
    val l = receipts.get(r)
    val res = if (kern.runs.get(r).scope.in(kern.scopes.keys())) Kern::Settle_Result_Snapshot(l.snapshot)
              else Kern::Settle_Result_Dropped(Kern::Dropped_Dropped)
    all {
      receipts' = without(receipts, r),
      epoch' = epoch, toStart' = toStart, toRelease' = toRelease, live' = live, dirs' = dirs,
      commit(plugin_runtime_kernel(Kern::settle({ rid: r, l: l, result: res }))),
    }
  }

  // 移除目录：取走待移除的目录并删掉它。
  action releaseDir(r: Kern::RunId): bool = all {
    r.in(toRelease),
    toRelease' = toRelease.exclude(Set(r)),
    dirs' = without(dirs, r),
    epoch' = epoch, toStart' = toStart, live' = live, receipts' = receipts,
    commit(NoCall),
  }

  // ---------- 子会话 ----------
  // 交回结束截面：子会话把结束截面交给宿主后停下，回执等宿主送达。
  action handBack(r: Kern::RunId, s: Lcf::Snapshot, w: Lcf::Tree, ws: Set[Lcf::Path]): bool = all {
    r.in(live),
    r.in(kern.runs.keys()),
    not(snapshotTaken(s)),
    live' = live.exclude(Set(r)),
    receipts' = receipts.put(r, { snapshot: s, tree: w, writes: ws }),
    epoch' = epoch, toStart' = toStart, toRelease' = toRelease, dirs' = dirs,
    commit(NoCall),
  }

  // ---------- 崩溃环境 ----------
  // omp 进程崩溃重启：子会话随进程结束，待启动线、未送达的回执与待移除队列清空，证明内核状态与磁盘上的目录保留。
  action crash: bool = all {
    epoch' = epoch + 1,
    toStart' = Set(),
    toRelease' = Set(),
    live' = Set(),
    receipts' = Map(),
    dirs' = dirs,
    commit(NoCall),
  }

  // ---------- 参与者 ----------
  // 编排者
  pure val participant_orchestrator = Set("openScope", "spawnRun", "checkCandidate", "closeScope", "dropScope", "reapRun", "releaseRun")
  val run_orchestrator = epoch
  // 宿主
  pure val participant_host = Set("startChild", "exitChild", "deliver", "releaseDir")
  // 子会话
  pure val participant_child = Set("handBack")
  // 崩溃环境
  pure val participant_crashEnv = Set("crash")

  action step = {
    nondet o = ROOTS.union(SNAPS).oneOf()
    nondet g = SCOPES.oneOf()
    nondet r = RUNS.oneOf()
    nondet s = SNAPS.oneOf()
    nondet from = ROOTS.union(SNAPS).oneOf()
    nondet w = TREES.oneOf()
    nondet ws = WRITES.oneOf()
    nondet t = THMS.oneOf()
    nondet pass = Set(true, false).oneOf()
    nondet roll = 1.to(8).oneOf()
    any {
      openScope(o, g), spawnRun(g, from, r), checkCandidate(from, t, pass),
      closeScope(g, t), all { roll <= 2, dropScope(g) }, reapRun(r), releaseRun(r),
      startChild(r), exitChild(r), deliver(r), releaseDir(r),
      handBack(r, s, w, ws),
      all { roll == 1, epoch < 1, crash },
    }
  }

  // ---------- 性质 ----------
  // 运行中的子会话有目录：每个仍在运行的子会话都还有它的隔离目录。
  val liveChildHasDir = live.forall(r => r.in(dirs.keys()))
  // 未送达的回执有目录：子会话已交回、回执尚未送达的推进，隔离目录都还在。
  val receiptHasDir = receipts.keys().forall(r => r.in(dirs.keys()))
  // 需要工作区的截面有目录：仍有工作区的已落地截面与待启动推进的已落地出发截面，产生它的推进的隔离目录都还在。
  val neededHasDir = kern.landedBy.keys().forall(s => not(needsDir(s)) or kern.landedBy.get(s).in(dirs.keys()))
  val safety = liveChildHasDir and receiptHasDir and neededHasDir

  // ---------- 覆盖目标 ----------
  // 晚到落地：子会话在所属范围结束前就已启动，回执在范围结束后才送达，结束截面被丢弃，不成为候选。
  val witnessLateLanding = match lastCall {
    | plugin_runtime_kernel(op) => match op {
        | settle(a) => a.result == Kern::Settle_Result_Dropped(Kern::Dropped_Dropped) and a.rid.in(dirs.keys())
        | _ => false
      }
    | _ => false
  }
  pure val maxSteps_witnessLateLanding = 30
  // 回执晚于子会话停下：子会话已停下，回执还没送达，目录只靠回执保住。
  val witnessReceiptHeld = receipts.keys().exists(r => not(r.in(live)) and r.in(dirs.keys()))
  pure val maxSteps_witnessReceiptHeld = 20
  // 停下后收回：子会话启动后没有交回结束截面就停下，编排者撤下它的在途推进。
  val witnessReaped = match lastCall {
    | plugin_runtime_kernel(op) => match op {
        | abandon(a) => a.rid.in(dirs.keys()) and not(a.rid.in(live))
        | _ => false
      }
    | _ => false
  }
  pure val maxSteps_witnessReaped = 30
  // 崩溃后释放：崩溃带走了仍在途的子会话，重启后的编排者把它从未落地的目录排进待移除。
  val witnessOrphanAfterCrash = epoch > 0 and toRelease.exists(r =>
    dirs.get(r) < epoch and not(kern.landedBy.keys().exists(s => kern.landedBy.get(s) == r)))
  pure val maxSteps_witnessOrphanAfterCrash = 40
  // 候选保留目录：推进已落地、子会话已停下，它既不是打开范围的起点也不是待启动推进的出发截面，只剩候选保住它仍在的目录。
  val witnessCandidateHeld = kern.candidates.keys().exists(s =>
    not(kern.landedBy.get(s).in(live)) and not(kern.scopes.keys().exists(g => kern.scopes.get(g).origin == s)) and
    not(pendingOrigin(s)) and kern.landedBy.get(s).in(dirs.keys()))
  pure val maxSteps_witnessCandidateHeld = 20
  // 放弃持有候选的范围：第一个结束的范围是被放弃的，它持有过的候选不再被任何东西持有，目录还在、可以释放。
  val witnessDroppedHeld = match lastCall {
    | plugin_runtime_kernel(op) => match op {
        | dropGoal(_) => kern.ended.size() == 1 and
            kern.landedBy.keys().exists(s => kern.landedBy.get(s).in(dirs.keys()) and not(owned(kern.landedBy.get(s))))
        | _ => false
      }
    | _ => false
  }
  pure val maxSteps_witnessDroppedHeld = 40
  // 候选收束：范围由已落地截面上的通过定理结束，范围放下候选，该截面的目录还在、不再被任何东西持有、可以释放。
  val witnessClosed = match lastCall {
    | plugin_runtime_kernel(op) => match op {
        | closeGoal(a) => {
            val s = kern.thms.get(a.t).concl.subject
            s.in(kern.landedBy.keys()) and kern.landedBy.get(s).in(dirs.keys()) and not(owned(kern.landedBy.get(s)))
          }
        | _ => false
      }
    | _ => false
  }
  pure val maxSteps_witnessClosed = 40
  // 出发截面保留目录：推进还在待启动线上，它的出发截面已不是候选也不是打开范围的起点，目录只靠待启动推进保住。
  val witnessPendingOrigin = kern.landedBy.keys().exists(s =>
    pendingOrigin(s) and not(Kern::held(kern.scopes, kern.candidates, s)) and
    not(kern.landedBy.get(s).in(live)) and kern.landedBy.get(s).in(dirs.keys()))
  pure val maxSteps_witnessPendingOrigin = 40
  // 起点保留目录：从已落地截面打开的范围仍打开，该截面已不是候选也不是待启动推进的出发截面、子会话已停下，目录只靠范围起点保住。
  val witnessNestedOrigin = kern.scopes.keys().exists(g => {
    val o = kern.scopes.get(g).origin
    o.in(kern.landedBy.keys()) and not(o.in(kern.candidates.keys())) and not(pendingOrigin(o)) and
    not(kern.landedBy.get(o).in(live)) and kern.landedBy.get(o).in(dirs.keys())
  })
  pure val maxSteps_witnessNestedOrigin = 40
  // 已移除目录：有落地过的推进的目录已被删掉，同时仍有运行中的子会话或候选持有自己的目录。
  val witnessReleased = kern.landedBy.keys().exists(s => not(kern.landedBy.get(s).in(dirs.keys()))) and
    (live.size() > 0 or kern.candidates.keys().size() > 0)
  pure val maxSteps_witnessReleased = 40
}
