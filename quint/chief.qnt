// Quint model of Chief's plan chain lifecycle, built from the code at a33a626 (not from the specs).
// It describes what the code does. Where the code and docs/specs/plan-chains.md disagree, the model follows the code.
// Abstractions: no strings or timestamps; thread ids are 1..MAXT in creation order (id order = created_at order);
// waves are 1-based and 0 means "none" (a null parent, no replaced row, no stackOn); the live status `pending` and the
// states archived/deleted are not modelled (so terminal = complete); the docs/ check of skipReview is assumed to pass
// (the model is then a superset of what the code admits).
// Wave 2 adds the review gate: the pure decision is quint/reviewGate.qnt; this file holds the gate state and its actions.
// Gate-lane rows (reviewers and fix runs) are rows of their own lane, so the plan-lane defs below never see them
// (the code's laneRows drops gate actors, waveSchedule.ts). Not modelled: restack/restacked refusals, the horizontal-plan lead order,
// an unplanned gate (its docs repair, the legacy tester and corrector), a chat fix run, the host's live-state checks, escalations.
module chief {
  import reviewGate.* from "./reviewGate"

  // ---- types --------------------------------------------------------------
  // PlanWave.dependsOn (waveSchedule.ts:8,18-21): absent = the legacy previous-wave default, [] = chain head, [k] = parent k.
  type Deps = | Default | NoDeps | On(int)
  type Wave = { deps: Deps, stackOn: int, design: bool, spec: bool, specsSkipped: bool, absent: bool }
  type Lane = | Implementation | Side | GateLane
  type Kind = | Worker | SpecWriter | Designer | Reviewer | Fixer
  type State = | Starting | Active | Stopping | Idle | Ready | Blocked | Failed | Complete
  type Report = | NoReport | ReportReady | ReportBlocked
  type Path = | GatePass | SkipReview | Override | OwnerApproval | Superseded | GateSideEffect
  // seq = the row's report_seq, bumped by every report. Reviewers and fix runs: wave 0 / the target's wave, branch 0 / the target's branch.
  type Row = { wave: int, lane: Lane, kind: Kind, branch: int, state: State, lastReport: Report, replaces: int, approved: bool, seq: int }
  // A continuation also records what its guards saw: the prior's wave, whether it was the chain owner, whether it had reported ready.
  type Snapshot = { pending: Set[int], baseSettled: bool, priorWave: int, priorOwner: bool, priorReady: bool }
  // A reviewer's verdict: the branches with a blocking code finding (0 = untagged), a docs finding, the next thread id when it was
  // recorded (a thread with an id >= after was created after the verdict) and its order. request_changes <=> any blocking finding.
  type Verdict = { code: Set[int], docs: bool, after: int, n: int }
  // The review gate (threadStore.ts:72-93): order = the targets in TS pin order (waveSchedule.ts:312-335: workers in wave order, then side
  // writers); pins = target thread -> pinned report_seq; fixers = branch -> fix run.
  type Gate = { open: bool, order: List[int], pins: int -> int, reviewer: int, fixers: int -> int }
  // Ghosts: pending waves and unsettled targets when the gate opened; the branches the first fix run was owed;
  // the decision each gate-pass completion saw.
  type Ghost = { openPending: Set[int], haveFirst: bool, firstReq: Set[int], passDec: int -> Decision }

  pure val MAXT = 10

  // ---- state predicates ---------------------------------------------------
  // BUSY_STATUSES (runtime/constants.ts:8) minus `pending`; terminal (types.ts:23-24) minus archived/deleted.
  pure def isBusy(s: State): bool = s == Starting or s == Active or s == Stopping
  pure def isTerminal(s: State): bool = s == Complete
  // waveSchedule.ts:84,86
  pure def isReady(r: Row): bool = r.state == Ready or (r.state == Idle and r.lastReport == ReportReady)
  pure def isSettled(r: Row): bool = isReady(r) or r.state == Complete
  // planProgress.ts:30
  pure def neverReported(r: Row): bool = r.lastReport == NoReport and (r.state == Idle or r.state == Blocked or r.state == Failed)
  // planLifecycle.ts (v-c): a prior whose last report was ready and that is ready, idle after that report, or complete.
  pure def reportedReady(r: Row): bool = r.lastReport == ReportReady and (isReady(r) or r.state == Complete)

  // ---- wave graph (waveSchedule.ts:18-60,116-125) -------------------------
  pure def minOf(s: Set[int]): int = if (s.size() == 0) 0 else s.fold(1000, (a, b) => if (b < a) b else a)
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
  pure def planWriterWave(waves: List[Wave]): int = maxS(1.to(length(waves)).filter(n => specWave(waves, n)))

  // ---- rows (waveSchedule.ts:166-259) -------------------------------------
  // waveWorkers: implementation-lane rows of wave n; latestWorker is the newest, i.e. the highest id.
  pure def waveWorkers(rows: int -> Row, n: int): Set[int] =
    rows.keys().filter(t => rows.get(t).wave == n and rows.get(t).lane == Implementation)
  pure def latestWorker(rows: int -> Row, n: int): int = maxS(waveWorkers(rows, n))
  pure def specWriters(rows: int -> Row, n: int): Set[int] =
    rows.keys().filter(t => rows.get(t).wave == n and rows.get(t).lane == Side)
  // chainOwner (waveSchedule.ts:229-238): newest implementation row over the chain, a live row before a finished one; 0 = none.
  pure def chainOwner(rows: int -> Row, waves: List[Wave], n: int): int = {
    val inChain = toSet(chainOf(waves, n))
    val ids = rows.keys().filter(t => rows.get(t).lane == Implementation and inChain.contains(rows.get(t).wave))
    val live = ids.filter(t => not(isTerminal(rows.get(t).state)))
    if (live.size() > 0) maxS(live) else maxS(ids)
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
  // The branch holder check (delegation.ts:396-413): any non-terminal row on the branch other than the replaced one, unless it coexists.
  // The gate's exceptions are in delegateFix; legacy testers are not modelled.
  pure def holderExists(rows: int -> Row, prior: int, branch: int, lane: Lane, wave: int): bool =
    rows.keys().exists(t => rows.get(t).branch == branch and not(isTerminal(rows.get(t).state)) and t != prior
      and not(coexists(rows.get(t), lane, wave)))
  pure def baseSettled(rows: int -> Row, waves: List[Wave], w: int): bool = {
    val k = waves.nth(w - 1).stackOn
    k == 0 or (latestWorker(rows, k) != 0 and isSettled(rows.get(latestWorker(rows, k))))
  }

  // ---- the review gate, as views of the state ---------------------------------------------
  pure def gateActors(g: Gate): Set[int] = g.fixers.keys().map(b => g.fixers.get(b)).union(if (g.reviewer == 0) Set() else Set(g.reviewer))
  pure def isGateMember(g: Gate, t: int): bool = g.open and (g.pins.keys().contains(t) or gateActors(g).contains(t))
  // delegation.ts:356-361: a fix run still working blocks a docs repair (only while some target is not complete).
  pure def busyFixer(rows: int -> Row, g: Gate): bool =
    g.open and g.pins.keys().exists(t => rows.get(t).state != Complete)
    and g.fixers.keys().exists(b => {
      val f = rows.get(g.fixers.get(b))
      not(isTerminal(f.state)) and not(isReady(f)) and f.state != Blocked and f.state != Failed and f.lastReport != ReportBlocked
    })
  // reviewStart.ts: `down` = the actor is missing, failed or blocked.
  pure def downRow(rows: int -> Row, t: int): bool = t == 0 or not(rows.keys().contains(t)) or rows.get(t).state == Failed or rows.get(t).state == Blocked
  pure def requestsChanges(v: Verdict): bool = v.code.size() > 0 or v.docs
  pure def owes(d: Decision, b: int): bool = match d { | Fix(bs) => bs.contains(b) | _ => false }
  pure def isFixDecision(d: Decision): bool = match d { | Fix(_) => true | _ => false }
  pure def independent(waves: List[Wave]): bool = 1.to(length(waves)).forall(n => waves.nth(n - 1).stackOn == 0)   // nextAction.ts:160

  // reviewBlock (planProgress.ts:190-224) for a plan worker t, minus restack: not a design wave, t is its wave's latest worker and
  // a chain tip, no wave pending, no Spec Writer owed.
  pure def latestSide(rows: int -> Row, n: int): int = maxS(specWriters(rows, n))
  pure def writerPending(rows: int -> Row, waves: List[Wave], n: int): bool = {
    val l = latestSide(rows, n)
    specWave(waves, n) and (if (l == 0) n == planWriterWave(waves) else not(isSettled(rows.get(l))))
  }
  pure def reviewAllowed(rows: int -> Row, waves: List[Wave], t: int): bool = {
    val r = rows.get(t)
    r.lane == Implementation and r.kind == Worker and latestWorker(rows, r.wave) == t and successorOf(waves, r.wave) == 0
    and pendingWaves(rows, waves) == Set() and 1.to(length(waves)).forall(n => not(writerPending(rows, waves, n)))
  }
  // reviewTargetsFor (waveSchedule.ts:312-336), in its order: each wave's latest non-design worker in wave order, unless complete (the started
  // one stays), then each wave's latest side writer in wave order unless complete. The horizontal-plan lead order is not modelled.
  pure def reviewTargets(rows: int -> Row, waves: List[Wave], t: int): List[int] = {
    val ws = range(1, length(waves) + 1)
    val impl = ws.foldl([], (acc, n) => {
      val l = latestWorker(rows, n)
      if (l != 0 and not(designRow(waves, rows.get(l))) and (l == t or rows.get(l).state != Complete)) acc.append(l) else acc
    })
    ws.foldl(impl, (acc, n) => {
      val l = latestSide(rows, n)
      if (l != 0 and rows.get(l).state != Complete) acc.append(l) else acc
    })
  }

  // gateOf (nextAction.ts:151-171): the decision's input, read from the rows.
  pure val noVerdict: Verdict = { code: Set(), docs: false, after: 0, n: 0 }
  pure def actorOf(rows: int -> Row, revs: int -> Verdict, t: int): Actor =
    if (t == 0 or not(rows.keys().contains(t))) noActor
    else {
      val r = rows.get(t)
      val v = if (revs.keys().contains(t)) revs.get(t) else noVerdict
      { present: true, id: t, ready: isReady(r), never: neverReported(r), docs: v.docs, code: v.code,
        st: if (r.state == Failed) AFailed else if (r.state == Blocked) ABlocked else if (r.state == Complete) AComplete else AOther }
    }
  // The reviewer of the newest verdict recorded at or before `bound` (reviewLedger.ts newestVerdictReviewer, verdictReviewerAt).
  pure def reviewerAt(revs: int -> Verdict, bound: int): int = {
    val c = revs.keys().filter(a => revs.get(a).after <= bound)
    maxS(c.filter(a => c.forall(b => revs.get(b).n <= revs.get(a).n)))
  }
  // fixChains (planProgress.ts:35-44): one target per branch that can carry a fix run, in target order; the first is the untagged fallback.
  pure def chainTargets(waves: List[Wave], rows: int -> Row, g: Gate): List[int] = {
    val firstOfBranch = g.order.select(u => rows.get(u).kind != SpecWriter).foldl([], (acc, u) =>
      if (acc.indices().exists(i => rows.get(acc.nth(i)).branch == rows.get(u).branch)) acc else acc.append(u))
    if (independent(waves) and length(firstOfBranch) > 0) firstOfBranch else if (length(g.order) == 0) [] else [g.order.nth(0)]
  }
  pure def firstFixId(g: Gate): int = minOf(g.fixers.keys().map(b => g.fixers.get(b)))
  pure def gateInput(waves: List[Wave], rows: int -> Row, revs: int -> Verdict, g: Gate): Input = {
    val newest = reviewerAt(revs, 1000)
    val ff = firstFixId(g)
    val chainList = if (g.open) chainTargets(waves, rows, g) else []
    {
      gate: g.open, refused: not(g.open) and not(rows.keys().exists(t => reviewAllowed(rows, waves, t))),
      moved: g.pins.keys().exists(t => rows.get(t).seq != g.pins.get(t)),
      named: actorOf(rows, revs, g.reviewer), settled: actorOf(rows, revs, newest),
      original: actorOf(rows, revs, if (ff == 0) 0 else reviewerAt(revs, ff)),
      fixers: g.fixers.keys().mapBy(b => actorOf(rows, revs, g.fixers.get(b))),
      verdictAt: if (newest == 0) 0 else revs.get(newest).after, hasVerdict: newest != 0,
      writers: rows.keys().filter(t => rows.get(t).lane == Side and rows.get(t).kind == SpecWriter).mapBy(t =>
        { id: t, replaces: rows.get(t).replaces, settled: isSettled(rows.get(t)), terminal: isTerminal(rows.get(t).state), blocked: rows.get(t).state == Blocked, failed: rows.get(t).state == Failed }),
      gateWriters: g.pins.keys().filter(t => rows.get(t).kind == SpecWriter).size(),
      chains: toSet(chainList).map(u => rows.get(u).branch), firstChain: if (length(chainList) == 0) 0 else rows.get(chainList.nth(0)).branch,
      targetBranches: g.pins.keys().map(u => rows.get(u).branch), independent: independent(waves),
    }
  }
  pure def decisionOf(waves: List[Wave], rows: int -> Row, revs: int -> Verdict, g: Gate): Decision = gateDecision(gateInput(waves, rows, revs, g))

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
  var gate: Gate
  var revs: int -> Verdict
  var ghost: Ghost

  pure val noGate: Gate = { open: false, order: [], pins: Map(), reviewer: 0, fixers: Map() }
  pure val noGhost: Ghost = { openPending: Set(), haveFirst: false, firstReq: Set(), passDec: Map() }
  action initWith(p: List[Wave]): bool = all {
    plan' = p, rows' = Map(), nextId' = 1, completedBy' = Map(), delegatedWhen' = Map(),
    gate' = noGate, revs' = Map(), ghost' = noGhost,
  }
  action keepGate: bool = all { gate' = gate, revs' = revs, ghost' = ghost }
  action init: bool = {
    nondet p = FIXTURES.oneOf()
    initWith(p)
  }
  // Everything but `rows` unchanged.
  action keepAll: bool = all { plan' = plan, nextId' = nextId, completedBy' = completedBy, delegatedWhen' = delegatedWhen, keepGate }
  action stutter: bool = all { rows' = rows, keepAll }

  // ---- delegation -----------------------------------------------------------
  // One accepted chief_delegate: a new row in `Starting`; a replaced prior is completed by completeSuperseded.
  // The caller sets gate, revs and ghost. `completes`: delegation.ts:476-478, the replaced row completes (a row that is already
  // complete keeps its first path); a gate target that a gate fix run replaces stays (keepsTarget), and a gate's reviewer replaces nothing.
  action spawnOn(w: int, lane: Lane, kind: Kind, branch: int, prior: int, completes: bool, snap: Snapshot): bool = {
    val row: Row = { wave: w, lane: lane, kind: kind, branch: branch, state: Starting, lastReport: NoReport, replaces: prior, approved: false, seq: 0 }
    val supersede = completes and prior != 0 and not(isTerminal(rows.get(prior).state))
    all {
      nextId <= MAXT,
      rows' = (if (supersede) rows.set(prior, { ...rows.get(prior), state: Complete }) else rows).put(nextId, row),
      completedBy' = if (supersede) completedBy.put(prior, Superseded) else completedBy,
      delegatedWhen' = delegatedWhen.put(nextId, snap),
      nextId' = nextId + 1,
      plan' = plan,
    }
  }
  action spawn(w: int, lane: Lane, kind: Kind, prior: int, snap: Snapshot): bool = all {
    spawnOn(w, lane, kind, headOf(plan, w), prior, true, snap), keepGate,
  }
  // The snapshot of a row that continues no prior.
  pure def snapOf(pending: Set[int], baseOk: bool): Snapshot = { pending: pending, baseSettled: baseOk, priorWave: 0, priorOwner: true, priorReady: true }
  pure def designRow(waves: List[Wave], r: Row): bool = r.wave != 0 and waves.nth(r.wave - 1).design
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
    spawn(w, Implementation, kindOf(plan, w), 0, snapOf(pendingWaves(rows, plan), baseSettled(rows, plan, w))),
  }

  // replaces: <prior> on wave w. planLifecycle.ts:119-125 (a side-lane prior is not replaced by a worker), :154-156 (same chain),
  // delegation.ts:336 (the prior is not busy), :387-395 (a wave that builds on a design wave needs its approval), :396-413 (branch holder),
  // planLifecycle.ts (v): (v-a) the prior is the chain owner, (v-b) w is the prior's own wave (a restart) or its successor, (v-c) the successor
  // wave needs the prior's ready report. Exceptions outside this action: fix runs (delegateFix), a side-lane prior, the cross-plan split (not modelled).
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
      // delegation.ts:350-355 and fixAdmission: a gate target or fix run is changed through the gate's fix run, not a continuation
      // (a chat fix on a completed one is not modelled)
      not(isGateMember(gate, prior)),
      prior == chainOwner(rows, plan, w),
      w == rows.get(prior).wave or w == successorOf(plan, rows.get(prior).wave),
      w == rows.get(prior).wave or reportedReady(rows.get(prior)),
      pd == 0 or not(plan.nth(pd - 1).design) or (designer != 0 and rows.get(designer).approved),
      not(holderExists(rows, prior, headOf(plan, w), Implementation, w)),
      spawn(w, Implementation, kindOf(plan, w), prior, { pending: pendingWaves(rows, plan), baseSettled: true,
        priorWave: rows.get(prior).wave, priorOwner: prior == chainOwner(rows, plan, w), priorReady: reportedReady(rows.get(prior)) }),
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
    not(busyFixer(rows, gate)),
    spawn(w, Side, SpecWriter, 0, snapOf(pendingWaves(rows, plan), true)),
  }

  // ---- thread life cycle (the live/idle cycle is abstract) ----------------------
  action setState(t: int, s: State, r: Report): bool = all {
    rows' = rows.set(t, { ...rows.get(t), state: s, lastReport: r }),
    keepAll,
  }
  // lifecycle.ts:172-175 -> markActive (threadStore.ts:480-488): the live thread went active.
  action activate(t: int): bool = all { rows.get(t).state == Starting, setState(t, Active, rows.get(t).lastReport) }
  // chief_report ready|blocked (reserveReport, threadStore.ts:384-394, sets state and last_report_state together and bumps report_seq).
  // A reviewer's ready report is reviewerReport (it carries a verdict).
  action report(t: int, r: Report): bool = all {
    r != NoReport, rows.get(t).state == Active, rows.get(t).kind != Reviewer or r == ReportBlocked,
    rows' = rows.set(t, { ...rows.get(t), state: if (r == ReportReady) Ready else Blocked, lastReport: r, seq: rows.get(t).seq + 1 }),
    keepAll,
  }
  // lifecycle.ts:177-179 -> recordState (threadStore.ts:472-478): the turn ended; the row keeps last_report_state. (A ready, blocked or
  // complete row keeps its state at lifecycle.ts:178; the model's Active-only endTurn never meets one.)
  action endTurn(t: int): bool = all { rows.get(t).state == Active, setState(t, Idle, rows.get(t).lastReport) }
  // lifecycle.ts:177,179 -> recordState: the live thread failed; last_report_state is kept.
  action crash(t: int): bool = all { rows.get(t).state == Starting or rows.get(t).state == Active, setState(t, Failed, rows.get(t).lastReport) }
  // chief_continue (continueThread, delegation.ts:484-517): refuses only a row whose state is ready or complete (:493, :500); any
  // other row, a failed one too, is nudged and markContinued (threadStore.ts:331-340) sets it active in place, with last_report_state kept.
  action startTurn(t: int): bool = all {
    rows.get(t).state != Ready, rows.get(t).state != Complete,
    setState(t, Active, rows.get(t).lastReport),
  }
  action beginStop(t: int): bool = all { rows.get(t).state == Active, setState(t, Stopping, rows.get(t).lastReport) }
  // stopThread (completion.ts:189-201, threadStore.ts:376-381): only a busy row; blocked, last_report_state unchanged.
  action stop(t: int): bool = all { isBusy(rows.get(t).state), setState(t, Blocked, rows.get(t).lastReport) }
  // recordOwnerApproval (completion.ts:154-163): a design-wave row that is not terminal, not busy, and last reported ready.
  action ownerApprove(t: int): bool = all {
    designRow(plan, rows.get(t)) and rows.get(t).lane == Implementation,
    not(isTerminal(rows.get(t).state)), not(isBusy(rows.get(t).state)),
    rows.get(t).lastReport == ReportReady,
    rows' = rows.set(t, { ...rows.get(t), approved: true }),
    keepAll,
  }

  // ---- completion without a gate (completion.ts:73-149) ---------------------
  action completeAs(t: int, p: Path): bool = all {
    not(isBusy(rows.get(t).state)), not(isTerminal(rows.get(t).state)),   // completion.ts:75-79
    rows' = rows.set(t, { ...rows.get(t), state: Complete }),
    completedBy' = completedBy.put(t, p),
    plan' = plan, nextId' = nextId, delegatedWhen' = delegatedWhen, keepGate,
  }
  // completion.ts:99-115: a worker (not a reviewer), not a design wave, a ready last report, no busy actor on its gate.
  action completeSkipReview(t: int): bool = all {
    rows.get(t).kind != Reviewer, not(designRow(plan, rows.get(t))), rows.get(t).lastReport == ReportReady,
    not(isGateMember(gate, t) and gateActors(gate).exists(a => isBusy(rows.get(a).state))),
    completeAs(t, SkipReview),
  }
  // completion.ts:116-125: any row that is not busy or terminal, with a reason.
  action completeOverride(t: int): bool = completeAs(t, Override)
  // completion.ts:17-18: a design-wave row with the owner's recorded approval.
  action completeOwnerApproval(t: int): bool = all { designRow(plan, rows.get(t)), rows.get(t).approved, completeAs(t, OwnerApproval) }

  // ---- the review gate: start, reviewer, fix runs, docs repair, pass ------------------------
  pure val gateSnap: Snapshot = snapOf(Set(), true)
  // reviewStart.ts:225-302. The gate opens on a plan worker that reviewRefusal admits, pins every target at its report_seq, launches
  // the reviewer.
  action openGate(t: int): bool = {
    val tg = reviewTargets(rows, plan, t)
    all {
      rows.keys().contains(t), not(gate.open), reviewAllowed(rows, plan, t), length(tg) > 0,
      spawnOn(0, GateLane, Reviewer, 0, 0, false, gateSnap),
      gate' = { open: true, order: tg, pins: toSet(tg).mapBy(u => rows.get(u).seq), reviewer: nextId, fixers: Map() },
      revs' = revs,
      ghost' = { ...ghost, openPending: pendingWaves(rows, plan).union(toSet(tg).filter(u => not(isSettled(rows.get(u))))) },
    }
  }
  // A launch on an existing gate re-pins the head only (reviewStart.ts:277-282); the pinned report_seq stays. Before a fix run it
  // restarts a down reviewer; after one it is the advisory re-review, once (reviewStart.ts:247-257).
  action launchReviewer(t: int): bool = {
    val afterFix = gate.fixers.keys().size() > 0
    val settledId = reviewerAt(revs, 1000)
    val advisoryRunning = afterFix and not(downRow(rows, gate.reviewer)) and gate.reviewer != settledId
    val rereview = afterFix and not(advisoryRunning) and (gate.reviewer == settledId or downRow(rows, gate.reviewer))
      and settledId != 0 and requestsChanges(revs.get(settledId))
      and gate.fixers.keys().forall(b => isSettled(rows.get(gate.fixers.get(b))))
      and not(isFixDecision(decisionOf(plan, rows, revs, gate))) and revs.keys().size() == 1
    all {
      gate.open, rows.keys().contains(t), reviewAllowed(rows, plan, t),
      if (afterFix) rereview else downRow(rows, gate.reviewer),
      spawnOn(0, GateLane, Reviewer, 0, 0, false, gateSnap),
      gate' = { ...gate, reviewer: nextId }, revs' = revs, ghost' = ghost,
    }
  }
  // chief_report ready from a reviewer: request_changes <=> blocking findings (reportIntake.ts:179-180).
  action reviewerReport(t: int, code: Set[int], docs: bool): bool = all {
    rows.get(t).kind == Reviewer, rows.get(t).state == Active,
    rows' = rows.set(t, { ...rows.get(t), state: Ready, lastReport: ReportReady, seq: rows.get(t).seq + 1 }),
    revs' = revs.put(t, { code: code, docs: docs, after: nextId, n: revs.keys().size() + 1 }),
    plan' = plan, nextId' = nextId, completedBy' = completedBy, delegatedWhen' = delegatedWhen, gate' = gate, ghost' = ghost,
  }
  // A gate fix run: only where the decision asks for one (fixAdmission, delegation.ts:274-309). It replaces its chain's target, which
  // stays (keepsTarget), or that chain's never-reported fix run (delegation.ts:289-303), which completes. The gate's holder exceptions
  // (delegation.ts:396-413): its pinned targets do not hold the branch.
  action delegateFix(b: int): bool = {
    val owned = gate.fixers.keys().contains(b)
    val cand = toSet(chainTargets(plan, rows, gate)).filter(u => rows.get(u).branch == b)
    val prior = if (owned) gate.fixers.get(b) else minOf(cand)
    all {
      gate.open, owes(decisionOf(plan, rows, revs, gate), b), prior != 0,
      not(isBusy(rows.get(prior).state)),
      if (owned) neverReported(rows.get(prior)) else rows.get(prior).state != Complete,
      not(rows.keys().exists(u => rows.get(u).branch == b and u != prior and not(isTerminal(rows.get(u).state))
        and rows.get(u).lane != Side and not(gate.pins.keys().contains(u)))),
      spawnOn(rows.get(prior).wave, GateLane, Fixer, b, prior, owned, gateSnap),
      gate' = { ...gate, fixers: gate.fixers.put(b, nextId) }, revs' = revs,
      ghost' = if (owned or gate.fixers.keys().size() > 0) ghost
        else { ...ghost, haveFirst: true, firstReq: routed(gateInput(plan, rows, revs, gate)) },
    }
  }
  // A planned gate's docs repair: a side-lane Spec Writer replacing the gate's first writer target (planProgress.ts:143). Only an unplanned
  // gate's repair keeps its target (docsRepairGate, delegation.ts:263-266), so keepsTarget is false and completeSuperseded completes the
  // replaced writer (delegation.ts:476-478); its pinned report_seq stays. planLifecycle.ts:127-141 does not apply to a repair.
  action delegateDocsRepair: bool = {
    val prior = minOf(gate.pins.keys().filter(t => rows.get(t).kind == SpecWriter))
    all {
      gate.open, decisionOf(plan, rows, revs, gate) == DocsRepair, prior != 0,
      not(isBusy(rows.get(prior).state)), not(busyFixer(rows, gate)),
      not(holderExists(rows, prior, rows.get(prior).branch, Side, rows.get(prior).wave)),
      spawnOn(rows.get(prior).wave, Side, SpecWriter, rows.get(prior).branch, prior, true, snapOf(pendingWaves(rows, plan), true)),
      keepGate,
    }
  }
  // completion.ts:116-142: a target, fix run or the reviewer completes only when the gate decision is pass; the last target's
  // completion completes the gate's idle actors with it.
  action completeGatePass(t: int): bool = {
    val dec = decisionOf(plan, rows, revs, gate)
    val after = rows.set(t, { ...rows.get(t), state: Complete })
    val side = gateActors(gate).filter(a => a != t and not(isTerminal(after.get(a).state)) and not(isBusy(after.get(a).state)))
    val last = gate.pins.keys().forall(u => after.get(u).state == Complete)
    all {
      gate.open, isGateMember(gate, t), dec == Pass,
      not(isBusy(rows.get(t).state)), not(isTerminal(rows.get(t).state)),
      rows' = if (last) side.fold(after, (m, a) => m.set(a, { ...m.get(a), state: Complete })) else after,
      completedBy' = (if (last) side.fold(completedBy, (m, a) => m.put(a, GateSideEffect)) else completedBy).put(t, GatePass),
      ghost' = { ...ghost, passDec: ghost.passDec.put(t, dec) },
      plan' = plan, nextId' = nextId, delegatedWhen' = delegatedWhen, gate' = gate, revs' = revs,
    }
  }
  // Not a Chief tool: the owner continues a pinned target in the host. Used only by reportSeqMovedEscalatesTest, to move its report_seq.
  action externalTurn(t: int): bool = all {
    gate.open, gate.pins.keys().contains(t), rows.get(t).state == Idle or rows.get(t).state == Ready,
    setState(t, Active, rows.get(t).lastReport),
  }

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
  action stepGate: bool = {
    nondet t = rows.keys().oneOf()
    nondet b = 1.to(length(plan)).oneOf()
    nondet code = 0.to(length(plan)).powerset().oneOf()
    nondet docs = Set(true, false).oneOf()
    any { openGate(t), launchReviewer(t), reviewerReport(t, code, docs), delegateFix(b), delegateDocsRepair, completeGatePass(t) }
  }
  action step: bool = any { stepWave, stepContinuation, stepRow, stepGate }

  // ---- invariants that hold on the code ---------------------------------------
  val implRows: Set[int] = rows.keys().filter(t => rows.get(t).lane == Implementation)
  val sideRows: Set[int] = rows.keys().filter(t => rows.get(t).lane == Side)
  val fixRows: Set[int] = rows.keys().filter(t => rows.get(t).kind == Fixer)
  // Implementation-lane rows and gate fix runs: the rows that write the branch (a reviewer and a side-lane writer do not).
  val busyImpl: Set[int] = implRows.union(fixRows).filter(t => isBusy(rows.get(t).state))

  // Spec 606 ("at most one active implementation-lane thread"), read as: busy; a gate fix run is an implementation-lane thread.
  val oneBusyImplementationPerBranch: bool =
    busyImpl.forall(a => busyImpl.forall(b => a == b or rows.get(a).branch != rows.get(b).branch))
  // The code's holder check is stronger: no two non-terminal implementation rows on one branch. The gate's pinned targets are
  // the one exception: a fix run works on their branch (delegation.ts:396-413).
  val oneLiveImplementationPerBranch: bool = {
    val live = implRows.filter(t => not(isTerminal(rows.get(t).state)) and not(gate.pins.keys().contains(t)))
    live.forall(a => live.forall(b => a == b or rows.get(a).branch != rows.get(b).branch))
  }
  val oneLiveSideWriterPerWave: bool = {
    val live = sideRows.filter(t => not(isTerminal(rows.get(t).state)))
    live.forall(a => live.forall(b => a == b or rows.get(a).wave != rows.get(b).wave))
  }
  val sideWriterOnlyOnAnchor: bool = sideRows.forall(t => rows.get(t).wave == planWriterWave(plan) and rows.get(t).kind == SpecWriter)
  // Spec 607: one branch per chain; a chain starts once, and every later implementation row replaces a row of its own chain.
  val chainOneBranch: bool =
    rows.keys().filter(t => rows.get(t).kind != Reviewer).forall(t => rows.get(t).branch == headOf(plan, rows.get(t).wave))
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
  // planLifecycle.ts:137-138, read from the snapshot taken when the writer was delegated (a docs repair replaces a writer: not checked).
  val specWriterAfterAllSettled: bool = sideRows.filter(t => rows.get(t).replaces == 0).forall(t => delegatedWhen.get(t).pending == Set())
  // planLifecycle.ts:179-182
  val stackedHeadAfterBaseSettled: bool =
    implRows.forall(t => rows.get(t).replaces != 0 or plan.nth(rows.get(t).wave - 1).stackOn == 0 or delegatedWhen.get(t).baseSettled)
  // completion.ts:17-18 and delegation.ts:387-395: a design row completes by the owner's approval, an override,
  // or its successor after approval (completeSuperseded needs the approval first).
  val designCompletesOnlyByOwnerOrOverride: bool =
    rows.keys().forall(t => not(designRow(plan, rows.get(t)) and rows.get(t).state == Complete)
      or rows.get(t).approved or completedBy.get(t) == Override
      // named exception, design revision (nextAction.ts:106: on the owner's requested changes a fresh designer replaces the design row on its
      // own wave; the successor wave still needs the latest designer's approval, delegation.ts:387-395)
      or rows.keys().exists(u => rows.get(u).replaces == t and rows.get(u).wave == rows.get(t).wave))
  // planLifecycle.ts (v-a), (v-b), (v-c), read from the snapshot taken when the continuation was delegated.
  val continuations: Set[int] = implRows.filter(t => rows.get(t).replaces != 0)
  val continuationReplacesOwner: bool = continuations.forall(t => delegatedWhen.get(t).priorOwner)
  val continuationOnOwnOrSuccessorWave: bool =
    continuations.forall(t => rows.get(t).wave == delegatedWhen.get(t).priorWave or rows.get(t).wave == successorOf(plan, delegatedWhen.get(t).priorWave))
  val continuationAdvancesOnlyAfterReady: bool =
    continuations.forall(t => rows.get(t).wave == delegatedWhen.get(t).priorWave or delegatedWhen.get(t).priorReady)
  val completionPathKnown: bool =
    rows.keys().filter(t => rows.get(t).state == Complete) == completedBy.keys()
  // ---- wave 2: the gate ----
  val currentInput: Input = gateInput(plan, rows, revs, gate)
  // Liveness (checked once with `quint verify --temporal=delegatedSettles`, not part of npm test): a delegated first thread leaves Active.
  temporal delegatedSettles: bool =
    always((rows.keys().contains(1) and rows.get(1).state == Active) implies eventually(rows.get(1).state != Active))
  // A fix run that was replaced never reported (delegation.ts:289-303), so the gate has one counted fix run per branch.
  val oneCountedFixRunPerBranch: bool = {
    val replaced = fixRows.filter(t => fixRows.exists(u => rows.get(u).replaces == t))
    val newest = fixRows.exclude(replaced)
    newest.forall(a => newest.forall(b => a == b or rows.get(a).branch != rows.get(b).branch))
    and replaced.forall(t => rows.get(t).lastReport == NoReport)
  }
  // At a Pass decision (planProgress.ts:132) docs are settled and every branch the original verdict owes has a counted fix run
  // (not a never-reported one) that is ready or complete (planProgress.ts:115,130-132).
  val passImpliesRequiredFixRunsDone: bool = {
    val i = currentInput
    gateDecision(i) != Pass or (docsSettled(i) and routed(i).forall(b => i.fixers.keys().contains(b) and not(i.fixers.get(b).never) and done(i.fixers.get(b))))
  }
  // planProgress.ts:117-118: an advisory re-review adds no required fix branch.
  val rereviewAddsNoObligation: bool = not(ghost.haveFirst) or routed(currentInput) == ghost.firstReq
  // reviewRefusal: the gate opens when every wave and every Spec Writer is settled.
  val reviewOnlyAfterAllReady: bool = ghost.openPending == Set()
  // Every gate-pass completion saw the decision `pass`; a gate side effect needs a gate pass.
  val gatePassOnlyOnPass: bool =
    completedBy.keys().forall(t => completedBy.get(t) != GatePass or (ghost.passDec.keys().contains(t) and ghost.passDec.get(t) == Pass))
    and (not(completedBy.keys().exists(t => completedBy.get(t) == GateSideEffect)) or completedBy.keys().exists(t => completedBy.get(t) == GatePass))
  // delegation.ts:476-478 keepsTarget: a fix run never completes the chain target it replaces.
  val chainTargetNotSupersededByFix: bool =
    fixRows.forall(f => {
      val p = rows.get(f).replaces
      not(gate.pins.keys().contains(p)) or not(completedBy.keys().contains(p) and completedBy.get(p) == Superseded)
    })

  val invariant: bool = all {
    oneBusyImplementationPerBranch, oneLiveImplementationPerBranch, oneLiveSideWriterPerWave, sideWriterOnlyOnAnchor,
    chainOneBranch, chainStartedOnce, specWriterAfterAllSettled, stackedHeadAfterBaseSettled,
    designCompletesOnlyByOwnerOrOverride, completionPathKnown,
    continuationReplacesOwner, continuationOnOwnOrSuccessorWave, continuationAdvancesOnlyAfterReady,
    oneCountedFixRunPerBranch, passImpliesRequiredFixRunsDone, rereviewAddsNoObligation, reviewOnlyAfterAllReady,
    gatePassOnlyOnPass, chainTargetNotSupersededByFix,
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
  // Fails: secondFirstWriterFailsCandidateTest (quint test quint/chief.qnt --match=secondFirstWriterFailsCandidateTest).
  val candidateOneSideWriterRowPerPlan: bool = sideRows.size() <= 1
  // The brief's liveness as a safety check: every owed fix run done, docs settled, the reviewer settled => the gate passes.
  // Fails: a pinned target that reports again after the fix run moves its pin, and the gate escalates (allFixedImpliesPassFailsTest).
  val allFixedImpliesPass: bool = {
    val i = currentInput
    val rev = effective(i)
    not(gate.open and rev.present and (rev.ready or rev.st == AComplete) and docsSettled(i)
      and routed(i).forall(b => i.fixers.keys().contains(b) and not(i.fixers.get(b).never) and done(i.fixers.get(b))))
    or gateDecision(i) == Pass
  }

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

  // F3 (closed): the owner is blocked, so the successor wave is refused; its own wave restarts (planLifecycle.ts (v-c)).
  run blockedOwner = initWith(fixChain).then(delegateHead(1)).then(activate(1)).then(report(1, ReportBlocked))
  run continuationBeforeReadyRefusedTest = blockedOwner.then(delegateContinuation(2, 1)).fail()
  run blockedRestartTest = blockedOwner
    .then(delegateContinuation(1, 1))
    .then(all {
      assert(rows.get(1).state == Complete and rows.get(1).lastReport == ReportBlocked and rows.get(2).state == Starting and rows.get(2).wave == 1),
      assert(invariant),
      stutter,
    })
  // F3, F4 (closed): only the chain owner is replaced, and only on its own wave or its successor.
  run happyTwoWaves = initWith(fixChain)
    .then(delegateHead(1)).then(activate(1)).then(report(1, ReportReady))
  run nonOwnerRefusedTest = happyTwoWaves
    .then(delegateContinuation(2, 1)).then(activate(2)).then(report(2, ReportReady))
    .then(delegateContinuation(3, 1)).fail()
  run skipWaveRefusedTest = happyTwoWaves.then(delegateContinuation(3, 1)).fail()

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
    .then(delegateContinuation(2, 2))
    .then(all { assert(rows.get(2).state == Complete and rows.get(3).state == Starting and rows.get(3).wave == 2), assert(invariant), stutter })

  // The design wave completes by the owner's approval, and its successor needs that approval.
  run designReady = initWith(fixDesign).then(delegateHead(1)).then(activate(1)).then(report(1, ReportReady))
  run designRefusedSkipReviewTest = designReady.then(completeSkipReview(1)).fail()
  run designRefusedContinuationTest = designReady.then(delegateContinuation(2, 1)).fail()
  run designWaveTest = designReady
    .then(ownerApprove(1))
    .then(delegateContinuation(2, 1))
    .then(all { assert(rows.get(1).state == Complete and completedBy.get(1) == Superseded and rows.get(1).kind == Designer), assert(invariant), stutter })

  // ---- the review gate: deterministic tests ---------------------------------------------------
  // One spec wave: worker 1 and its Spec Writer 2 ready; the gate opens on 1 (reviewer 3).
  run specReady = initWith(fixSpec)
    .then(delegateHead(1)).then(activate(1)).then(report(1, ReportReady))
    .then(delegateSpecWriter(1)).then(activate(2)).then(report(2, ReportReady))
  run gateOpen = specReady.then(openGate(1)).then(activate(3))
  run gateHappyTest = gateOpen.then(reviewerReport(3, Set(), false))
    .then(all {
      assert(decisionOf(plan, rows, revs, gate) == Pass),
      assert(gate.pins == Map(1 -> 1, 2 -> 1) and gate.reviewer == 3 and ghost.openPending == Set()),
      assert(invariant), stutter,
    })
    .then(completeGatePass(1))
    .then(all { assert(rows.get(1).state == Complete and completedBy.get(1) == GatePass and rows.get(3).state == Ready), stutter })
    .then(completeGatePass(2))
    // the last target completes: the gate's idle reviewer completes with it (completion.ts:134-142)
    .then(all { assert(rows.get(3).state == Complete and completedBy.get(3) == GateSideEffect), assert(invariant), stutter })
  run reviewRefusedPendingTest = initWith(fixSpec).then(delegateHead(1)).then(activate(1)).then(openGate(1)).fail()
  run reviewRefusedWriterOwedTest = initWith(fixSpec).then(delegateHead(1)).then(activate(1)).then(report(1, ReportReady)).then(openGate(1)).fail()

  // Two independent branches: heads 1 and 2, wave 3 (spec) continues 2. Rows 1, 3 and writer 4 are the targets; reviewer 5.
  run headsOpen = initWith(fixHeads)
    .then(delegateHead(1)).then(activate(1)).then(report(1, ReportReady))
    .then(delegateHead(2)).then(activate(2)).then(report(2, ReportReady))
    .then(delegateContinuation(3, 2)).then(activate(3)).then(report(3, ReportReady))
    .then(delegateSpecWriter(3)).then(activate(4)).then(report(4, ReportReady))
    .then(openGate(3)).then(activate(5))
  run headsGate = headsOpen.then(reviewerReport(5, Set(1, 2), false))
  run oneFixRunTest = headsGate
    .then(all { assert(gate.pins == Map(1 -> 1, 3 -> 1, 4 -> 1) and decisionOf(plan, rows, revs, gate) == Fix(Set(1, 2))), stutter })
    .then(delegateFix(1)).then(delegateFix(2))
    .then(all {
      assert(gate.fixers == Map(1 -> 6, 2 -> 7) and rows.get(6).replaces == 1 and rows.get(7).replaces == 3),
      assert(rows.get(1).state == Ready and rows.get(3).state == Ready),     // the chain targets stay
      assert(invariant), stutter,
    })
    .then(activate(6)).then(report(6, ReportReady)).then(activate(7)).then(report(7, ReportReady))
    .then(all { assert(decisionOf(plan, rows, revs, gate) == Pass and invariant), stutter })
  // Untagged findings go to the first carrier in TS pin order (wave order), not to the oldest thread: wave 2 is delegated first, wave 1 last.
  run outOfOrderOpen = initWith(fixHeads)
    .then(delegateHead(2)).then(activate(1)).then(report(1, ReportReady))
    .then(delegateContinuation(3, 1)).then(activate(2)).then(report(2, ReportReady))
    .then(delegateHead(1)).then(activate(3)).then(report(3, ReportReady))
    .then(delegateSpecWriter(3)).then(activate(4)).then(report(4, ReportReady))
    .then(openGate(2)).then(activate(5)).then(reviewerReport(5, Set(0), false))
  run untaggedFindingRoutesInWaveOrderTest = outOfOrderOpen
    .then(all {
      assert(gate.order == [3, 2, 4] and rows.get(3).wave == 1 and rows.get(2).wave == 3),
      assert(currentInput.chains == Set(1, 2) and currentInput.firstChain == 1 and decisionOf(plan, rows, revs, gate) == Fix(Set(1))),
      stutter,
    })
    .then(delegateFix(1))
    .then(all { assert(rows.get(6).replaces == 3 and gate.fixers == Map(1 -> 6)), assert(invariant), stutter })
  run untaggedFindingNotOnBranch2Test = outOfOrderOpen.then(delegateFix(2)).fail()
  run secondFixRunRefusedTest = headsGate.then(delegateFix(1)).then(delegateFix(1)).fail()

  run specFixOwed = gateOpen.then(reviewerReport(3, Set(0), false))
  run neverReportedFreesSlotTest = specFixOwed
    .then(delegateFix(1)).then(activate(4)).then(endTurn(4))
    .then(all { assert(neverReported(rows.get(4)) and decisionOf(plan, rows, revs, gate) == Fix(Set(1))), stutter })
    .then(delegateFix(1))
    .then(all {
      assert(gate.fixers == Map(1 -> 5) and rows.get(5).replaces == 4),
      assert(rows.get(4).state == Complete and completedBy.get(4) == Superseded),
      assert(invariant), stutter,
    })
    .then(activate(5)).then(report(5, ReportReady))
    .then(all { assert(decisionOf(plan, rows, revs, gate) == Pass), stutter })
  // A fix run that reported keeps its slot, even a blocked one: the gate escalates (delegation.ts:289-303).
  run reportedFixRunKeepsSlotTest = specFixOwed
    .then(delegateFix(1)).then(activate(4)).then(report(4, ReportBlocked))
    .then(all { assert(decisionOf(plan, rows, revs, gate) == Escalate(FixBlocked)), stutter })
    .then(delegateFix(1)).fail()

  // chief_continue resumes a failed fix run that had reported, in place: no new fix-run slot (delegation.ts:484-517, threadStore.ts:331-340).
  run failedFixer = specFixOwed
    .then(delegateFix(1)).then(activate(4)).then(report(4, ReportBlocked))
    .then(startTurn(4)).then(crash(4))
    .then(all {
      assert(rows.get(4).state == Failed and rows.get(4).lastReport == ReportBlocked and not(neverReported(rows.get(4)))),
      assert(decisionOf(plan, rows, revs, gate) == Escalate(FixFailed)), stutter,
    })
  run failedReportedFixerTest = failedFixer
    .then(startTurn(4))
    .then(all { assert(rows.get(4).state == Active and nextId == 5 and gate.fixers == Map(1 -> 4)), assert(invariant), stutter })
    .then(report(4, ReportReady))
    .then(all { assert(decisionOf(plan, rows, revs, gate) == Pass), assert(invariant), stutter })
  run failedFixRunKeepsSlotTest = failedFixer.then(delegateFix(1)).fail()

  // After the fix run, a re-review that asks for more code changes adds no fix run (planProgress.ts:117-118), and the gate passes.
  // Two independent carrier branches: the original verdict owes branch 1 only; the advisory verdict blocks on the unfixed branch 2.
  // A gateInput that read the current reviewer as the original would route to branch 2 and ask for a second fix run.
  run advisoryReady = headsOpen.then(reviewerReport(5, Set(1), false))
    .then(delegateFix(1)).then(activate(6)).then(report(6, ReportReady))
    .then(launchReviewer(3)).then(activate(7)).then(reviewerReport(7, Set(2), false))
  run advisoryRereviewTest = advisoryReady
    .then(all {
      assert(requestsChanges(revs.get(7)) and revs.get(7).code == Set(2) and gate.reviewer == 7),
      assert(currentInput.chains == Set(1, 2) and routed(currentInput) == Set(1) and ghost.firstReq == Set(1)),
      assert(decisionOf(plan, rows, revs, gate) == Pass),
      assert(gate.fixers == Map(1 -> 6) and fixRows == Set(6)),
      assert(invariant), stutter,
    })
    .then(completeGatePass(1)).then(completeGatePass(3)).then(completeGatePass(4))
    .then(all { assert(rows.get(6).state == Complete and rows.get(7).state == Complete and completedBy.get(4) == GatePass), assert(invariant), stutter })
  run advisoryFixRefusedTest = advisoryReady.then(delegateFix(2)).fail()
  run secondRereviewRefusedTest = advisoryReady.then(launchReviewer(3)).fail()

  // A pinned target that reports again moves its report_seq: the gate escalates and nothing completes (planProgress.ts:88-89).
  run movedGate = gateOpen.then(reviewerReport(3, Set(), false))
    .then(all { assert(decisionOf(plan, rows, revs, gate) == Pass), stutter })
    .then(externalTurn(1)).then(report(1, ReportReady))
  run reportSeqMovedEscalatesTest = movedGate
    .then(all { assert(rows.get(1).seq == 2 and gate.pins.get(1) == 1 and decisionOf(plan, rows, revs, gate) == Escalate(Moved)), assert(invariant), stutter })
  run movedRefusesPassTest = movedGate.then(completeGatePass(2)).fail()
  // allFixedImpliesPass does not hold: after a real fix the original fixer, the effective reviewer and the docs are settled, but a pinned
  // target that reports again moves its pin and the gate escalates instead of passing.
  run allFixedImpliesPassFailsTest = advisoryReady.then(externalTurn(1)).then(report(1, ReportReady))
    .then(all {
      assert(gate.open and effective(currentInput).ready and docsSettled(currentInput) and done(currentInput.fixers.get(1)) and routed(currentInput) == Set(1)),
      assert(decisionOf(plan, rows, revs, gate) == Escalate(Moved) and not(allFixedImpliesPass)), assert(invariant), stutter,
    })

  // Docs findings go to a side-lane Spec Writer that replaces the gate's writer target (planProgress.ts:143). A planned gate's repair is
  // ordinary supersession: the old writer completes, its pin stays, the gate waits for the repair, then passes.
  run docsRepairTest = gateOpen.then(reviewerReport(3, Set(), true))
    .then(all { assert(decisionOf(plan, rows, revs, gate) == DocsRepair and not(docsSettled(currentInput))), stutter })
    .then(delegateDocsRepair)
    .then(all {
      assert(rows.get(2).state == Complete and completedBy.get(2) == Superseded and gate.pins.get(2) == 1),
      assert(rows.get(4).lane == Side and rows.get(4).replaces == 2 and rows.get(1).state == Ready),
      // docs repair pending: the gate waits and the pass implication has nothing to hold yet
      assert(decisionOf(plan, rows, revs, gate) == Wait and not(docsSettled(currentInput))), assert(invariant), stutter,
    })
    .then(activate(4)).then(report(4, ReportReady))
    .then(all { assert(decisionOf(plan, rows, revs, gate) == Pass and docsSettled(currentInput)), assert(invariant), stutter })
    .then(completeGatePass(1))
    .then(all { assert(rows.get(1).state == Complete and rows.get(3).state == Complete and completedBy.get(1) == GatePass), assert(invariant), stutter })
  // candidateOneSideWriterRowPerPlan fails: once the plan's writer is complete, a second first-writer row follows (F5).
  run secondFirstWriterFailsCandidateTest = specReady.then(completeOverride(2)).then(delegateSpecWriter(1))
    .then(all { assert(sideRows == Set(2, 3) and rows.get(3).replaces == 0 and not(candidateOneSideWriterRowPerPlan)), assert(invariant), stutter })
  // A reviewer that failed before reporting is restarted (decision restart), not replaced by a fix path.
  run reviewerRestartTest = gateOpen.then(crash(3))
    .then(all { assert(decisionOf(plan, rows, revs, gate) == Restart), stutter })
    .then(launchReviewer(1))
    .then(all { assert(gate.reviewer == 4 and invariant), stutter })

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
  pure val r: Row = { wave: 1, lane: Implementation, kind: Worker, branch: 1, state: Idle, lastReport: ReportReady, replaces: 0, approved: false, seq: 0 }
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
