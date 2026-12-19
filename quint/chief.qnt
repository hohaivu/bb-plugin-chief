// Quint model of Chief's plan chain lifecycle, built from the code at a33a626 (not from the specs).
// It describes what the code does. Where the code and docs/specs/plan-chains.md disagree, the model follows the code.
// Abstractions: no strings or timestamps; thread ids are 1..MAXT in creation order (id order = created_at order);
// waves are 1-based and 0 means "none" (a null parent, no replaced row, no stackOn); the live status `pending` and the
// states archived/deleted are not modelled (so terminal = complete); the docs/ check of skipReview is assumed to pass
// (the model is then a superset of what the code admits); the review gate is wave 2.
module chief {
  // ---- types --------------------------------------------------------------
  // PlanWave.dependsOn (waveSchedule.ts:8,18-21): absent = the legacy previous-wave default, [] = chain head, [k] = parent k.
  type Deps = | Default | NoDeps | On(int)
  type Wave = { deps: Deps, stackOn: int, design: bool, spec: bool, specsSkipped: bool, absent: bool }
  type Lane = | Implementation | Side
  type Kind = | Worker | SpecWriter | Designer
  type State = | Starting | Active | Stopping | Idle | Ready | Blocked | Failed | Complete
  type Report = | NoReport | ReportReady | ReportBlocked
  type Path = | GatePass | SkipReview | Override | OwnerApproval | Superseded | GateSideEffect
  type Row = { wave: int, lane: Lane, kind: Kind, branch: int, state: State, lastReport: Report, replaces: int, approved: bool }
  type Snapshot = { pending: Set[int], baseSettled: bool }

  pure val MAXT = 8

  // ---- state predicates ---------------------------------------------------
  // BUSY_STATUSES (runtime/constants.ts:8) minus `pending`; terminal (types.ts:23-24) minus archived/deleted.
  pure def isBusy(s: State): bool = s == Starting or s == Active or s == Stopping
  pure def isTerminal(s: State): bool = s == Complete
  // waveSchedule.ts:84,86
  pure def isReady(r: Row): bool = r.state == Ready or (r.state == Idle and r.lastReport == ReportReady)
  pure def isSettled(r: Row): bool = isReady(r) or r.state == Complete
  // planProgress.ts:30
  pure def neverReported(r: Row): bool = r.lastReport == NoReport and (r.state == Idle or r.state == Blocked or r.state == Failed)

  // ---- wave graph (waveSchedule.ts:18-60,116-125) -------------------------
  pure def minOf(s: Set[int]): int = if (s.size() == 0) 0 else s.fold(1000, (a, b) => if (b < a) b else a)
  pure def maxOf(s: Set[int]): int = s.fold(0, (a, b) => if (b > a) b else a)
  pure def toSet(l: List[int]): Set[int] = l.indices().map(i => l.nth(i))

  pure def parentOf(waves: List[Wave], n: int): int =
    match waves.nth(n - 1).deps {
      | On(k) => k
      | NoDeps => 0
      | Default => if (n > 1) n - 1 else 0
    }
  pure def successorOf(waves: List[Wave], n: int): int =
    minOf(1.to(length(waves)).filter(i => not(waves.nth(i - 1).absent) and parentOf(waves, i) == n))
  pure def headOf(waves: List[Wave], n: int): int =
    1.to(length(waves)).fold(n, (h, _) => if (parentOf(waves, h) == 0) h else parentOf(waves, h))
  pure def chainOf(waves: List[Wave], n: int): List[int] =
    1.to(length(waves)).fold([headOf(waves, n)], (c, _) => {
      val s = successorOf(waves, c.nth(length(c) - 1))
      if (s == 0) c else c.append(s)
    })
  pure def heads(waves: List[Wave]): Set[int] = 1.to(length(waves)).filter(i => parentOf(waves, i) == 0)
  pure def tips(waves: List[Wave]): Set[int] =
    1.to(length(waves)).filter(i => not(waves.nth(i - 1).absent) and successorOf(waves, i) == 0)
  // waveSchedule.ts:116-125
  pure def specWave(waves: List[Wave], n: int): bool = {
    val w = waves.nth(n - 1)
    w.spec and not(w.design) and not(w.specsSkipped)
  }
  pure def planWriterWave(waves: List[Wave]): int = maxOf(1.to(length(waves)).filter(n => specWave(waves, n)))

  // ---- rows (waveSchedule.ts:166-259) -------------------------------------
  pure def liveRows(rows: int -> Row): Set[int] = rows.keys().filter(t => not(isTerminal(rows.get(t).state)))
  // waveWorkers: implementation-lane rows of wave n; latestWorker is the newest, i.e. the highest id.
  pure def waveWorkers(rows: int -> Row, n: int): Set[int] =
    rows.keys().filter(t => rows.get(t).wave == n and rows.get(t).lane == Implementation)
  pure def latestWorker(rows: int -> Row, n: int): int = maxOf(waveWorkers(rows, n))
  pure def specWriters(rows: int -> Row, n: int): Set[int] =
    rows.keys().filter(t => rows.get(t).wave == n and rows.get(t).lane == Side)
  // chainOwner (waveSchedule.ts:229-238): newest implementation row over the chain, a live row before a finished one; 0 = none.
  pure def chainOwner(rows: int -> Row, waves: List[Wave], n: int): int = {
    val inChain = toSet(chainOf(waves, n))
    val ids = rows.keys().filter(t => rows.get(t).lane == Implementation and inChain.contains(rows.get(t).wave))
    val live = ids.filter(t => not(isTerminal(rows.get(t).state)))
    if (live.size() > 0) maxOf(live) else maxOf(ids)
  }
  // pendingWaves (waveSchedule.ts:253-259)
  pure def pendingWaves(rows: int -> Row, waves: List[Wave]): Set[int] =
    1.to(length(waves)).filter(n => {
      val l = latestWorker(rows, n)
      not(waves.nth(n - 1).absent) and (l == 0 or not(isSettled(rows.get(l))))
    })
  // waveSchedule.ts:155-157
  pure def coexists(r: Row, lane: Lane, wave: int): bool =
    if (lane == Side) (r.lane != Side or r.wave != wave) else r.lane == Side
  // The branch holder check (delegation.ts:396-413, the plan-lane part): any non-terminal row on the branch
  // other than the replaced one, unless it coexists. Gate fix runs and legacy testers are wave 2.
  pure def holderExists(rows: int -> Row, prior: int, branch: int, lane: Lane, wave: int): bool =
    rows.keys().exists(t => rows.get(t).branch == branch and not(isTerminal(rows.get(t).state)) and t != prior
      and not(coexists(rows.get(t), lane, wave)))
  pure def baseSettled(rows: int -> Row, waves: List[Wave], w: int): bool = {
    val k = waves.nth(w - 1).stackOn
    k == 0 or (latestWorker(rows, k) != 0 and isSettled(rows.get(latestWorker(rows, k))))
  }

  // ---- fixtures: constant plans that init picks from ----------------------
  pure def wv(d: Deps): Wave = { deps: d, stackOn: 0, design: false, spec: false, specsSkipped: false, absent: false }
  // (a) one chain 1 -> 2 -> 3, wave 3 spec
  pure val fixChain: List[Wave] = [wv(NoDeps), wv(On(1)), { ...wv(On(2)), spec: true }]
  // (b) two independent heads 1 and 2 -> 3, wave 3 spec
  pure val fixHeads: List[Wave] = [wv(NoDeps), wv(NoDeps), { ...wv(On(2)), spec: true }]
  // (c) head 1 and a stacked head 2 (stackOn 1)
  pure val fixStacked: List[Wave] = [wv(NoDeps), { ...wv(NoDeps), stackOn: 1 }]
  // (d) a chain whose wave 1 is a design wave
  pure val fixDesign: List[Wave] = [{ ...wv(NoDeps), design: true }, wv(On(1))]
  // (e) one spec wave
  pure val fixSpec: List[Wave] = [{ ...wv(NoDeps), spec: true }]
  // (f) a stored legacy plan with no dependsOn and an absent wave 3
  pure val fixLegacy: List[Wave] = [wv(Default), wv(Default), { ...wv(Default), absent: true }]
  pure val FIXTURES: Set[List[Wave]] = Set(fixChain, fixHeads, fixStacked, fixDesign, fixSpec, fixLegacy)

  // ---- state ----------------------------------------------------------------
  var plan: List[Wave]
  var rows: int -> Row
  var nextId: int
  // The path that completed each complete row (ghost: the code stores none).
  var completedBy: int -> Path
  // Ghost snapshots at delegation time, for the invariants that need them.
  var delegatedWhen: int -> Snapshot

  action initWith(p: List[Wave]): bool = all {
    plan' = p, rows' = Map(), nextId' = 1, completedBy' = Map(), delegatedWhen' = Map(),
  }
  action init: bool = {
    nondet p = FIXTURES.oneOf()
    initWith(p)
  }
  action stutter: bool = all {
    plan' = plan, rows' = rows, nextId' = nextId, completedBy' = completedBy, delegatedWhen' = delegatedWhen,
  }

  // ---- delegation -----------------------------------------------------------
  // One accepted chief_delegate: a new row in `Starting`; a replaced prior is completed by completeSuperseded.
  action spawn(w: int, lane: Lane, kind: Kind, prior: int, snap: Snapshot): bool = {
    val row: Row = { wave: w, lane: lane, kind: kind, branch: headOf(plan, w), state: Starting, lastReport: NoReport, replaces: prior, approved: false }
    // delegation.ts:476-478: the replaced row completes (a row that is already complete keeps its first path).
    val supersede = prior != 0 and not(isTerminal(rows.get(prior).state))
    all {
      nextId <= MAXT,
      rows' = (if (supersede) rows.set(prior, { ...rows.get(prior), state: Complete }) else rows).put(nextId, row),
      completedBy' = if (supersede) completedBy.put(prior, Superseded) else completedBy,
      delegatedWhen' = delegatedWhen.put(nextId, snap),
      nextId' = nextId + 1,
      plan' = plan,
    }
  }
  pure def kindOf(waves: List[Wave], w: int): Kind = if (waves.nth(w - 1).design) Designer else Worker

  // A fresh chain head. planLifecycle.ts:173-177 (no parent, chain not started), :179-182 (a stacked base is settled),
  // delegation.ts:396-413 (branch holder).
  action delegateHead(w: int): bool = all {
    w >= 1, w <= length(plan),
    not(plan.nth(w - 1).absent),
    parentOf(plan, w) == 0,
    chainOwner(rows, plan, w) == 0,
    baseSettled(rows, plan, w),
    not(holderExists(rows, 0, headOf(plan, w), Implementation, w)),
    spawn(w, Implementation, kindOf(plan, w), 0, { pending: pendingWaves(rows, plan), baseSettled: baseSettled(rows, plan, w) }),
  }

  // replaces: <prior> on wave w. planLifecycle.ts:119-125 (a side-lane prior is not replaced by a worker), :154-156 (same chain),
  // delegation.ts:336 (the prior is not busy), :387-395 (a wave that builds on a design wave needs its approval), :396-413 (branch holder).
  // There is NO guard that the prior is the chain owner, that wave w follows the prior's wave, or that the prior reported ready
  // (findings F3, F4); the holder check is the only thing that ties the prior to the owner.
  action delegateContinuation(w: int, prior: int): bool = {
    val pd = parentOf(plan, w)
    val designer = if (rows.get(prior).wave == pd) prior else latestWorker(rows, pd)
    all {
      rows.keys().contains(prior),
      w >= 1, w <= length(plan),
      not(plan.nth(w - 1).absent),
      rows.get(prior).lane == Implementation,
      toSet(chainOf(plan, w)).contains(rows.get(prior).wave),
      not(isBusy(rows.get(prior).state)),
      pd == 0 or not(plan.nth(pd - 1).design) or (designer != 0 and rows.get(designer).approved),
      not(holderExists(rows, prior, headOf(plan, w), Implementation, w)),
      spawn(w, Implementation, kindOf(plan, w), prior, { pending: pendingWaves(rows, plan), baseSettled: true }),
    }
  }

  // The plan's first side-lane Spec Writer. planLifecycle.ts:127-132 (not a design wave), :133-141 (anchor wave only, nothing pending,
  // no live writer on the wave), :162-165 (the chain owner's branch), delegation.ts:396-413 (branch holder).
  action delegateSpecWriter(w: int): bool = all {
    w >= 1, w <= length(plan),
    specWave(plan, w),
    w == planWriterWave(plan),
    pendingWaves(rows, plan) == Set(),
    specWriters(rows, w).filter(t => not(isTerminal(rows.get(t).state))) == Set(),
    chainOwner(rows, plan, w) != 0,
    not(holderExists(rows, 0, headOf(plan, w), Side, w)),
    spawn(w, Side, SpecWriter, 0, { pending: pendingWaves(rows, plan), baseSettled: true }),
  }

  // ---- thread life cycle (the live/idle cycle is abstract) ----------------------
  action setState(t: int, s: State, r: Report): bool = all {
    rows' = rows.set(t, { ...rows.get(t), state: s, lastReport: r }),
    plan' = plan, nextId' = nextId, completedBy' = completedBy, delegatedWhen' = delegatedWhen,
  }
  action activate(t: int): bool = all { rows.get(t).state == Starting, setState(t, Active, rows.get(t).lastReport) }
  // chief_report ready|blocked (reserveReport sets state and last_report_state together).
  action report(t: int, r: Report): bool = all {
    r != NoReport, rows.get(t).state == Active,
    setState(t, if (r == ReportReady) Ready else Blocked, r),
  }
  action endTurn(t: int): bool = all { rows.get(t).state == Active, setState(t, Idle, rows.get(t).lastReport) }
  action crash(t: int): bool = all { rows.get(t).state == Starting or rows.get(t).state == Active, setState(t, Failed, rows.get(t).lastReport) }
  // chief_continue on an idle, ready or blocked row.
  action startTurn(t: int): bool = all {
    rows.get(t).state == Idle or rows.get(t).state == Ready or rows.get(t).state == Blocked,
    setState(t, Active, rows.get(t).lastReport),
  }
  action beginStop(t: int): bool = all { rows.get(t).state == Active, setState(t, Stopping, rows.get(t).lastReport) }
  // stopThread (completion.ts:189-201, threadStore.ts:376-381): only a busy row; blocked, last_report_state unchanged.
  action stop(t: int): bool = all { isBusy(rows.get(t).state), setState(t, Blocked, rows.get(t).lastReport) }
  // recordOwnerApproval (completion.ts:154-163): a design-wave row that is not terminal, not busy, and last reported ready.
  action ownerApprove(t: int): bool = all {
    plan.nth(rows.get(t).wave - 1).design and rows.get(t).lane == Implementation,
    not(isTerminal(rows.get(t).state)), not(isBusy(rows.get(t).state)),
    rows.get(t).lastReport == ReportReady,
    rows' = rows.set(t, { ...rows.get(t), approved: true }),
    plan' = plan, nextId' = nextId, completedBy' = completedBy, delegatedWhen' = delegatedWhen,
  }

  // ---- completion without a gate (completion.ts:73-149) ---------------------
  action completeAs(t: int, p: Path): bool = all {
    not(isBusy(rows.get(t).state)), not(isTerminal(rows.get(t).state)),   // completion.ts:75-79
    rows' = rows.set(t, { ...rows.get(t), state: Complete }),
    completedBy' = completedBy.put(t, p),
    plan' = plan, nextId' = nextId, delegatedWhen' = delegatedWhen,
  }
  pure def designRow(waves: List[Wave], r: Row): bool = waves.nth(r.wave - 1).design
  // completion.ts:99-115: not a design wave, a ready last report; no gate or review actor exists before wave 2.
  action completeSkipReview(t: int): bool = all {
    not(designRow(plan, rows.get(t))), rows.get(t).lastReport == ReportReady,
    completeAs(t, SkipReview),
  }
  // completion.ts:116-125: any row that is not busy or terminal, with a reason.
  action completeOverride(t: int): bool = completeAs(t, Override)
  // completion.ts:17-18: a design-wave row with the owner's recorded approval.
  action completeOwnerApproval(t: int): bool = all { designRow(plan, rows.get(t)), rows.get(t).approved, completeAs(t, OwnerApproval) }

  // ---- step -------------------------------------------------------------------
  action stepWave: bool = {
    nondet w = 1.to(length(plan)).oneOf()
    any { delegateHead(w), delegateSpecWriter(w) }
  }
  action stepContinuation: bool = {
    nondet w = 1.to(length(plan)).oneOf()
    nondet prior = rows.keys().oneOf()
    delegateContinuation(w, prior)
  }
  action stepRow: bool = {
    nondet t = rows.keys().oneOf()
    any {
      activate(t), report(t, ReportReady), report(t, ReportBlocked), endTurn(t), crash(t), startTurn(t),
      beginStop(t), stop(t), ownerApprove(t), completeSkipReview(t), completeOverride(t), completeOwnerApproval(t),
    }
  }
  action step: bool = any { stepWave, stepContinuation, stepRow }

  // ---- invariants that hold on the code ---------------------------------------
  val implRows: Set[int] = rows.keys().filter(t => rows.get(t).lane == Implementation)
  val sideRows: Set[int] = rows.keys().filter(t => rows.get(t).lane == Side)
  val busyImpl: Set[int] = implRows.filter(t => isBusy(rows.get(t).state))

  // Spec 606 ("at most one active implementation-lane thread"), read as: busy.
  val oneBusyImplementationPerBranch: bool =
    busyImpl.forall(a => busyImpl.forall(b => a == b or rows.get(a).branch != rows.get(b).branch))
  // The code's holder check is stronger: no two non-terminal implementation rows on one branch.
  val oneLiveImplementationPerBranch: bool = {
    val live = implRows.filter(t => not(isTerminal(rows.get(t).state)))
    live.forall(a => live.forall(b => a == b or rows.get(a).branch != rows.get(b).branch))
  }
  val oneLiveSideWriterPerWave: bool = {
    val live = sideRows.filter(t => not(isTerminal(rows.get(t).state)))
    live.forall(a => live.forall(b => a == b or rows.get(a).wave != rows.get(b).wave))
  }
  val sideWriterOnlyOnAnchor: bool = sideRows.forall(t => rows.get(t).wave == planWriterWave(plan) and rows.get(t).kind == SpecWriter)
  // Spec 607: one branch per chain; a chain starts once, and every later implementation row replaces a row of its own chain.
  val chainOneBranch: bool =
    rows.keys().forall(t => rows.get(t).branch == headOf(plan, rows.get(t).wave))
    and implRows.forall(t => {
      val r = rows.get(t)
      if (r.replaces == 0) parentOf(plan, r.wave) == 0
      else rows.keys().contains(r.replaces) and rows.get(r.replaces).lane == Implementation
        and rows.get(r.replaces).branch == r.branch and r.replaces < t
    })
  val chainStartedOnce: bool = {
    val firsts = implRows.filter(t => rows.get(t).replaces == 0)
    firsts.forall(a => firsts.forall(b => a == b or rows.get(a).branch != rows.get(b).branch))
  }
  // planLifecycle.ts:137-138, read from the snapshot taken when the writer was delegated.
  val specWriterAfterAllSettled: bool = sideRows.forall(t => delegatedWhen.get(t).pending == Set())
  // planLifecycle.ts:179-182
  val stackedHeadAfterBaseSettled: bool =
    implRows.forall(t => rows.get(t).replaces != 0 or plan.nth(rows.get(t).wave - 1).stackOn == 0 or delegatedWhen.get(t).baseSettled)
  // completion.ts:17-18 and delegation.ts:387-395: a design row completes by the owner's approval, an override,
  // or its successor after approval (completeSuperseded needs the approval first).
  val designCompletesOnlyByOwnerOrOverride: bool =
    rows.keys().forall(t => not(designRow(plan, rows.get(t)) and rows.get(t).state == Complete)
      or rows.get(t).approved or completedBy.get(t) == Override
      // a restart of the design wave itself replaces the design row without approval (F4: the guard at delegation.ts:387-395 covers children only)
      or rows.keys().exists(u => rows.get(u).replaces == t and rows.get(u).wave == rows.get(t).wave))
  val completionPathKnown: bool =
    rows.keys().filter(t => rows.get(t).state == Complete) == completedBy.keys()
  // Nothing in wave 1 reaches the gate paths.
  val noGatePathWithoutGate: bool =
    completedBy.keys().forall(t => completedBy.get(t) != GatePass and completedBy.get(t) != GateSideEffect)

  val invariant: bool = all {
    oneBusyImplementationPerBranch, oneLiveImplementationPerBranch, oneLiveSideWriterPerWave, sideWriterOnlyOnAnchor,
    chainOneBranch, chainStartedOnce, specWriterAfterAllSettled, stackedHeadAfterBaseSettled,
    designCompletesOnlyByOwnerOrOverride, completionPathKnown, noGatePathWithoutGate,
  }

  // ---- candidate invariants that do NOT hold on the code (left out of `invariant`) -----------
  // The brief's "at most one active worker per branch": the plan's side-lane Spec Writer works beside a restarted implementation row
  // (documented at spec 606 as "plus at most one side-lane Spec Writer").
  val briefOneActiveWorkerPerBranch: bool = {
    val busy = rows.keys().filter(t => isBusy(rows.get(t).state))
    busy.forall(a => busy.forall(b => a == b or rows.get(a).branch != rows.get(b).branch))
  }
  // The brief's "a worker completes only via gate pass, skipReview or override": completeSuperseded is a fourth path (F2, spec 608).
  val briefCompletesOnlyViaGateSkipOverride: bool =
    completedBy.keys().forall(t => completedBy.get(t) == GatePass or completedBy.get(t) == SkipReview or completedBy.get(t) == Override)
  // F5 (new): the plan's one Spec Writer is not enforced once the first writer is complete: a second first-writer row can follow.
  val candidateOneSideWriterRowPerPlan: bool = sideRows.size() <= 1

  // ---- deterministic tests -------------------------------------------------------
  run happyChainTest = initWith(fixChain)
    .then(delegateHead(1)).then(activate(1)).then(report(1, ReportReady))
    .then(delegateContinuation(2, 1)).then(activate(2)).then(report(2, ReportReady))
    .then(delegateContinuation(3, 2)).then(activate(3)).then(report(3, ReportReady))
    .then(delegateSpecWriter(3)).then(activate(4)).then(report(4, ReportReady))
    .then(all {
      assert(rows.get(1).state == Complete and completedBy.get(1) == Superseded),
      assert(rows.get(2).state == Complete and completedBy.get(2) == Superseded),
      assert(rows.get(3).state == Ready and rows.get(4).lane == Side and rows.get(4).branch == 1),
      assert(rows.get(4).replaces == 0 and delegatedWhen.get(4).pending == Set()),
      assert(invariant),
      stutter,
    })

  // F3: the replaced owner is blocked, and the code still admits the continuation.
  run continuationBeforeReadyTest = initWith(fixChain)
    .then(delegateHead(1)).then(activate(1)).then(report(1, ReportBlocked))
    .then(delegateContinuation(2, 1))
    .then(all {
      assert(rows.get(1).state == Complete and rows.get(1).lastReport == ReportBlocked and rows.get(2).state == Starting),
      assert(invariant),
      stutter,
    })

  // A stacked head waits until its base wave's latest row is settled (planLifecycle.ts:179-182). Refusals are separate runs
  // because `.fail()` leaves no next state.
  run stackedStart = initWith(fixStacked)
  run stackedBaseRunning = stackedStart.then(delegateHead(1)).then(activate(1))
  run stackedBaseBlocked = stackedBaseRunning.then(report(1, ReportBlocked))
  run stackedRefusedBeforeBaseTest = stackedStart.then(delegateHead(2)).fail()
  run stackedRefusedWhileRunningTest = stackedBaseRunning.then(delegateHead(2)).fail()
  run stackedRefusedWhileBlockedTest = stackedBaseBlocked.then(delegateHead(2)).fail()
  run stackedHeadWaitsTest = stackedBaseBlocked
    .then(startTurn(1)).then(report(1, ReportReady))
    .then(delegateHead(2))
    .then(all { assert(rows.get(2).branch == 2 and delegatedWhen.get(2).baseSettled), assert(invariant), stutter })

  // A stopped row is blocked, not terminal: it holds the branch against a delegation that replaces an older row.
  run stoppedStart = initWith(fixChain)
    .then(delegateHead(1)).then(activate(1)).then(report(1, ReportReady))
    .then(delegateContinuation(2, 1)).then(activate(2))
    .then(stop(2))
  run stoppedRefusedReplaceOlderTest = stoppedStart.then(delegateContinuation(3, 1)).fail()
  run stoppedRefusedSpecWriterTest = stoppedStart.then(delegateSpecWriter(3)).fail()
  run stoppedRowHoldsBranchTest = stoppedStart
    .then(all { assert(rows.get(2).state == Blocked and rows.get(2).lastReport == NoReport and not(isSettled(rows.get(2)))), stutter })
    .then(delegateContinuation(3, 2))
    .then(all { assert(rows.get(2).state == Complete and rows.get(3).state == Starting), assert(invariant), stutter })

  // The design wave completes by the owner's approval, and its successor needs that approval.
  run designReady = initWith(fixDesign).then(delegateHead(1)).then(activate(1)).then(report(1, ReportReady))
  run designRefusedSkipReviewTest = designReady.then(completeSkipReview(1)).fail()
  run designRefusedContinuationTest = designReady.then(delegateContinuation(2, 1)).fail()
  run designWaveTest = designReady
    .then(ownerApprove(1))
    .then(delegateContinuation(2, 1))
    .then(all { assert(rows.get(1).state == Complete and completedBy.get(1) == Superseded and rows.get(1).kind == Designer), assert(invariant), stutter })

  // ---- one test per def that mirrors a TS function, on every fixture plan -------------------
  // Expected values come from running the TS functions (waveSchedule.ts, planProgress.ts) on the same plans.
  run graphDefsTest = initWith(fixChain).then(all {
    assert(parentOf(fixChain, 1) == 0 and parentOf(fixChain, 2) == 1 and parentOf(fixChain, 3) == 2),
    assert(successorOf(fixChain, 1) == 2 and successorOf(fixChain, 2) == 3 and successorOf(fixChain, 3) == 0),
    assert(chainOf(fixChain, 2) == [1, 2, 3] and heads(fixChain) == Set(1) and tips(fixChain) == Set(3)),
    assert(planWriterWave(fixChain) == 3),
    assert(chainOf(fixHeads, 1) == [1] and chainOf(fixHeads, 3) == [2, 3] and heads(fixHeads) == Set(1, 2) and tips(fixHeads) == Set(1, 3)),
    assert(planWriterWave(fixHeads) == 3),
    assert(parentOf(fixStacked, 2) == 0 and successorOf(fixStacked, 1) == 0 and heads(fixStacked) == Set(1, 2) and planWriterWave(fixStacked) == 0),
    assert(parentOf(fixDesign, 2) == 1 and chainOf(fixDesign, 1) == [1, 2] and planWriterWave(fixDesign) == 0),
    assert(planWriterWave(fixSpec) == 1 and tips(fixSpec) == Set(1)),
    assert(parentOf(fixLegacy, 1) == 0 and parentOf(fixLegacy, 2) == 1 and parentOf(fixLegacy, 3) == 2),
    assert(successorOf(fixLegacy, 2) == 0 and chainOf(fixLegacy, 3) == [1, 2] and tips(fixLegacy) == Set(2) and heads(fixLegacy) == Set(1)),
    assert(planWriterWave([{ ...wv(NoDeps), spec: true }, { ...wv(On(1)), spec: true }, { ...wv(On(2)), spec: true, specsSkipped: true }]) == 2),
    stutter,
  })
  pure val r: Row = { wave: 1, lane: Implementation, kind: Worker, branch: 1, state: Idle, lastReport: ReportReady, replaces: 0, approved: false }
  run rowDefsTest = initWith(fixChain).then(all {
    assert(isReady({ ...r, state: Ready, lastReport: NoReport }) and isReady(r) and not(isReady({ ...r, lastReport: ReportBlocked }))),
    assert(not(isReady({ ...r, state: Active })) and not(isReady({ ...r, state: Complete })) and not(isReady({ ...r, state: Blocked, lastReport: ReportReady }))),
    assert(isSettled({ ...r, state: Complete, lastReport: NoReport }) and isSettled(r) and not(isSettled({ ...r, state: Failed }))),
    assert(neverReported({ ...r, lastReport: NoReport }) and neverReported({ ...r, state: Blocked, lastReport: NoReport })
      and neverReported({ ...r, state: Failed, lastReport: NoReport })),
    assert(not(neverReported({ ...r, state: Active, lastReport: NoReport })) and not(neverReported({ ...r, state: Starting, lastReport: NoReport }))
      and not(neverReported({ ...r, state: Stopping, lastReport: NoReport })) and not(neverReported({ ...r, state: Ready, lastReport: NoReport }))
      and not(neverReported(r)) and not(neverReported({ ...r, state: Complete, lastReport: NoReport }))),
    stutter,
  })
}
