// 由 ssot gen 从 contract/*.vdmsl 生成；只读，不要手改。
module Vdm {
  type Opt[a] = | Nil | Some(a)
}
module Lcf {
  type Snapshot = str
  type Tree = str
  type Path = str
  type Trajectory = { parent: Snapshot -> Snapshot, tree: Snapshot -> Tree, writes: Snapshot -> Set[Path] }
  type Checker = str
  type Fails = { checker: Checker }
  type Text = str
  type Meets = { text: Text }
  type Passes = { checker: Checker }
  type Regressed = { checker: Checker, tests: Set[Path], prod: Set[Path] }
  type Atom = | Atom_Fails(Fails) | Atom_Meets(Meets) | Atom_Passes(Passes) | Atom_Regressed(Regressed)
  type Spec = Set[Atom]
  type Prop = { subject: Snapshot, spec: Spec }
  type Model = str
  type Oracle = { model: Model, attempt: int }
  type Thm = { concl: Prop, oracles: Set[Oracle] }
  type Reconciled = { tree: Tree, spec: Spec, oracles: Set[Oracle] }
  type Goal = { origin: Snapshot, spec: Spec }
  type Model_descends = (Trajectory, Snapshot, Snapshot) -> bool
  type Model_pathWrites = (Trajectory, Snapshot, Snapshot) -> Set[Path]
  type Model_conj = (Thm, Thm) -> Thm
  type RedGreen = { origin: Snapshot, red: Thm, green: Thm }
  type Model_regress = (Trajectory, Regressed, RedGreen) -> Thm
  type Model_closes = (Goal, Thm, Trajectory) -> bool
  type Model_oracleFree = Thm -> bool
  type Model_reconcile = (Thm, Trajectory, Tree) -> Reconciled
  type Model_mergeRecs = (Reconciled, Reconciled) -> Reconciled
  pure def ancestors(p: Snapshot -> Snapshot, b: Snapshot, n: int): Set[Snapshot] = range(0, n + 1).foldl(Map(), (tbl1, j2) => tbl1.put(j2, if (j2 == 0) Set(b) else { val s = tbl1.get((j2 - 1)); s.union(s.filter(x => (p.keys()).contains(x)).map(x => p.get(x))) })).get(n)
  pure def lineage(t: Trajectory, b: Snapshot): Set[Snapshot] = ancestors(t.parent, b, ((t.parent).keys()).size())
  pure def descends(t: Trajectory, a: Snapshot, b: Snapshot): bool = (lineage(t, b)).contains(a)
  pure def pathWrites(t: Trajectory, a: Snapshot, b: Snapshot): Set[Path] = (((lineage(t, b)).exclude(lineage(t, a))).filter(x => ((t.writes).keys()).contains(x)).map(x => (t.writes).get(x))).flatten()
  pure def conj(a: Thm, b: Thm): Thm = { concl: { subject: (a.concl).subject, spec: ((a.concl).spec).union((b.concl).spec) }, oracles: (a.oracles).union(b.oracles) }
  pure def regress(t: Trajectory, r: Regressed, e: RedGreen): Thm = { concl: { subject: ((e.green).concl).subject, spec: Set(Atom_Regressed(r)) }, oracles: Set() }
  pure def closes(g: Goal, th: Thm, t: Trajectory): bool = (g.spec).subseteq((th.concl).spec) and descends(t, g.origin, (th.concl).subject)
  pure def oracleFree(th: Thm): bool = th.oracles == Set()
  pure def reconcile(th: Thm, t: Trajectory, w: Tree): Reconciled = { tree: w, spec: (th.concl).spec, oracles: th.oracles }
  pure def mergeRecs(a: Reconciled, b: Reconciled): Reconciled = { tree: a.tree, spec: (a.spec).union(b.spec), oracles: (a.oracles).union(b.oracles) }
}
module plugin_runtime_kernel {
  import Lcf as Lcf
  type ScopeId = str
  type ThmId = str
  type RecId = str
  type RunId = str
  type Run = { scope: ScopeId, origin: Lcf::Snapshot }
  type Landing = { snapshot: Lcf::Snapshot, tree: Lcf::Tree, writes: Set[Lcf::Path] }
  type RedGreenRef = { origin: Lcf::Snapshot, red: ThmId, green: ThmId }
  type Failed = | Failed_Failed
  type Passed = | Passed_Passed
  type Unjudged = | Unjudged_Unjudged
  type Dropped = | Dropped_Dropped
  type Kernel = { traj: Lcf::Trajectory, thms: ThmId -> Lcf::Thm, recs: RecId -> Lcf::Reconciled, scopes: ScopeId -> Lcf::Goal, ended: Set[ScopeId], candidates: Lcf::Snapshot -> ScopeId, runs: RunId -> Run }
  pure val initial: Kernel = { traj: { parent: Map(), tree: Map(), writes: Map() }, thms: Map(), recs: Map(), scopes: Map(), ended: Set(), candidates: Map(), runs: Map() }
  type Settle_Result = | Settle_Result_Snapshot(Lcf::Snapshot) | Settle_Result_Dropped(Dropped)
  type Check_Result = | Check_Result_Failed(Failed) | Check_Result_ThmId(ThmId)
  type Refute_Result = | Refute_Result_Passed(Passed) | Refute_Result_ThmId(ThmId)
  type Judge_Result = | Judge_Result_ThmId(ThmId) | Judge_Result_Unjudged(Unjudged)
  type Call =
    | openGoal({ origin: Lcf::Snapshot, sp: Lcf::Spec, w: Lcf::Tree, result: ScopeId })
    | spawn({ sc: ScopeId, s: Lcf::Snapshot, result: RunId })
    | settle({ rid: RunId, l: Landing, result: Settle_Result })
    | abandon({ rid: RunId })
    | check({ c: Lcf::Checker, s: Lcf::Snapshot, result: Check_Result })
    | refute({ c: Lcf::Checker, s: Lcf::Snapshot, result: Refute_Result })
    | judge({ sp: Lcf::Spec, s: Lcf::Snapshot, o: Lcf::Oracle, result: Judge_Result })
    | conjoin({ a: ThmId, b: ThmId, result: ThmId })
    | regressed({ claim: Lcf::Regressed, e: RedGreenRef, result: ThmId })
    | closeGoal({ sc: ScopeId, t: ThmId, result: ThmId })
    | dropGoal({ sc: ScopeId })
    | reconcileThm({ t: ThmId, w: Lcf::Tree, result: RecId })
    | attest({ w: Lcf::Tree, sp: Lcf::Spec, result: RecId })
    | mergeReconciled({ a: RecId, b: RecId, result: RecId })
    | admitsHandBack({ c: Lcf::Checker, w: Lcf::Tree, result: bool })
}
module contract {
  import plugin_runtime_kernel as plugin_runtime_kernel
  type Call =
    | NoCall
    | plugin_runtime_kernel(plugin_runtime_kernel::Call)
}
