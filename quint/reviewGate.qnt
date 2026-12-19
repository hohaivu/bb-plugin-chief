// Quint port of Chief's review-gate decision, built from the code at a33a626 (not from the specs).
// `gateDecision` (src/plan/planProgress.ts:70-150) is pure, so this module has no state; quint/chief.qnt builds its input from its own rows.
// The branch order below is the code's order, first match wins. Where docs/specs/review-engine.md:384-406 orders it differently,
// the port follows the code (finding F7 in the wave 2 report).
// Abstractions: thread ids and branches are ints (0 = none); a reviewer's findings are the set of branches that carry a blocking code
// finding (0 = a finding with no `[branch] ` tag) plus a docs flag; archived and deleted rows are not modelled; only the planned-gate
// docs repair branch (planProgress.ts:145) is ported, so `Escalate(NoWriter)` is its only no-repair-row exit.
module reviewGate {
  type Why = | Moved | FixBlocked | FixFailed | Uncarried | DocsBlocked | DocsFailed | MultiDocs | NoWriter
  // planProgress.ts:57-66
  type Decision = | Start | Block | Restart | Wait | Escalate(Why) | Fix(Set[int]) | DocsRepair | Pass
  type AState = | AFailed | ABlocked | AComplete | AOther
  // A gate actor as the decision reads it: a reviewer (docs, code) or a fix run (st, ready, never).
  type Actor = { present: bool, id: int, st: AState, ready: bool, never: bool, docs: bool, code: Set[int] }
  type Writer = { id: int, replaces: int, settled: bool, terminal: bool, blocked: bool, failed: bool }
  type Input = {
    gate: bool, refused: bool,                         // a gate exists; the readiness refusal for an unopened gate
    moved: bool,                                       // a target's report_seq differs from its pin
    named: Actor, settled: Actor, original: Actor,     // gate.reviewer_thread_id; the newest verdict's reviewer; the first fix run's verdict's reviewer
    fixers: int -> Actor,                              // branch -> fix run
    verdictAt: int, hasVerdict: bool,                  // newest verdict time (a thread id counts as its creation time)
    writers: int -> Writer, gateWriters: int,          // every Spec Writer row of the plan; how many are gate targets
    chains: Set[int], firstChain: int, targetBranches: Set[int], independent: bool,
  }

  pure val noActor: Actor = { present: false, id: 0, st: AOther, ready: false, never: false, docs: false, code: Set() }
  pure def minS(s: Set[int]): int = s.fold(1000, (a, b) => if (b < a) b else a)
  pure def maxS(s: Set[int]): int = s.fold(0, (a, b) => if (b > a) b else a)

  // planProgress.ts:91-94: after the fix run, a pending or failed advisory re-review never holds the gate: the last settled verdict stands.
  pure def effective(i: Input): Actor =
    if (i.fixers.keys().size() > 0 and i.settled.present and not(i.named.present and i.named.id == i.settled.id)) i.settled else i.named
  // planProgress.ts:117: code fixes are owed by the original verdict alone.
  pure def originalOf(i: Input): Actor = if (i.original.present) i.original else effective(i)
  // planProgress.ts:47-54: a finding goes to the chain its tag names, else to the first chain.
  pure def routed(i: Input): Set[int] = originalOf(i).code.map(b => if (i.chains.contains(b)) b else i.firstChain)
  // planProgress.ts:115: a never-reported fix run is absent.
  pure def fixerLive(i: Input, b: int): bool = i.fixers.keys().contains(b) and not(i.fixers.get(b).never)
  pure def liveFixers(i: Input): Set[Actor] = i.fixers.keys().filter(b => fixerLive(i, b)).map(b => i.fixers.get(b))
  pure def done(a: Actor): bool = a.ready or a.st == AComplete
  // planProgress.ts:126
  pure def uncarried(i: Input): bool = i.independent and originalOf(i).code.exists(b => i.targetBranches.contains(b) and not(i.chains.contains(b)))
  // planProgress.ts:128
  pure def unfixed(i: Input): Set[int] = i.chains.filter(b => routed(i).contains(b) and not(fixerLive(i, b)))
  // planProgress.ts:103-106: the writers delegated after the verdict that no later one replaced; the newest live one is the one waited on.
  pure def repairIds(i: Input): Set[int] = {
    val after = if (i.hasVerdict) i.writers.keys().filter(w => w >= i.verdictAt) else Set()
    after.filter(w => not(after.exists(o => i.writers.get(o).replaces == w)))
  }
  pure def repairId(i: Input): int = {
    val rs = repairIds(i)
    val open = rs.filter(w => not(i.writers.get(w).settled) and not(i.writers.get(w).terminal))
    if (open.size() > 0) minS(open) else maxS(rs)
  }
  pure def multiDocs(i: Input): bool = effective(i).docs and i.gateWriters > 1
  // planProgress.ts:111
  pure def docsSettled(i: Input): bool =
    not(effective(i).docs) or (not(multiDocs(i)) and repairIds(i).size() > 0 and repairIds(i).forall(w => i.writers.get(w).settled))

  // planProgress.ts:86-149, in the code's order.
  pure def gateDecision(i: Input): Decision = {
    val rev = effective(i)
    val rid = repairId(i)
    val live = liveFixers(i)
    if (not(i.gate)) (if (i.refused) Block else Start)                                      // :87
    else if (i.moved) Escalate(Moved)                                                        // :88-89
    else if (not(rev.present) or rev.st == AFailed or rev.st == ABlocked) Restart            // :96
    else if (not(rev.ready) and rev.st != AComplete) Wait                                    // :97
    else if (live.exists(f => f.st == ABlocked)) Escalate(FixBlocked)                        // :122-123
    else if (live.exists(f => f.st == AFailed)) Escalate(FixFailed)                          // :124-125
    else if (uncarried(i)) Escalate(Uncarried)                                               // :126-127
    else if (unfixed(i).size() > 0) Fix(unfixed(i))                                          // :128-129
    else if (live.exists(f => not(done(f)))) Wait                                            // :130-131
    else if (docsSettled(i)) Pass                                                            // :132
    else if (rid != 0 and i.writers.get(rid).blocked) Escalate(DocsBlocked)                  // :134
    else if (rid != 0 and i.writers.get(rid).failed) Escalate(DocsFailed)                    // :135-136 (a failed repair never reports; it is not settled)
    else if (rid != 0 and not(i.writers.get(rid).settled) and not(i.writers.get(rid).terminal)) Wait   // :137
    else if (multiDocs(i)) Escalate(MultiDocs)                                               // :138
    else if (i.gateWriters > 0) DocsRepair                                                   // :145
    else Escalate(NoWriter)
  }

}

// The decision table, one test per row. Run with: quint test quint/reviewGate.qnt --main=reviewGateTests
module reviewGateTests {
  import reviewGate.*
  // ---- decision table tests (each row of the code's order; planProgress.ts:86-149) ---------------------------------------
  var tick: int
  action init: bool = tick' = 0
  action step: bool = tick' = tick
  pure def actor(id: int, st: AState, ready: bool): Actor = { ...noActor, present: true, id: id, st: st, ready: ready }
  pure def reviewerOf(id: int, ready: bool, code: Set[int], docs: bool): Actor = { ...actor(id, AOther, ready), code: code, docs: docs }
  pure val readyRev: Actor = reviewerOf(1, true, Set(), false)
  pure val gated: Input = {
    gate: true, refused: false, moved: false, named: readyRev, settled: readyRev, original: noActor, fixers: Map(),
    verdictAt: 0, hasVerdict: false, writers: Map(), gateWriters: 1, chains: Set(1, 2), firstChain: 1, targetBranches: Set(1, 2), independent: true,
  }
  pure val wr: Writer = { id: 9, replaces: 4, settled: false, terminal: false, blocked: false, failed: false }
  pure val withVerdict: Input = { ...gated, hasVerdict: true, verdictAt: 5, named: reviewerOf(1, true, Set(), true), settled: reviewerOf(1, true, Set(), true) }
  pure val fixOn1: Input = { ...gated, named: reviewerOf(1, true, Set(1), false), settled: reviewerOf(1, true, Set(1), false), original: reviewerOf(1, true, Set(1), false) }

  run noGateTest = init.then(all { assert(gateDecision({ ...gated, gate: false }) == Start and gateDecision({ ...gated, gate: false, refused: true }) == Block), step })
  // The moved pin outranks a missing reviewer (planProgress.ts:88 before :96).
  run movedFirstTest = init.then(all { assert(gateDecision({ ...gated, moved: true, named: noActor, settled: noActor }) == Escalate(Moved)), step })
  run restartWaitTest = init.then(all {
    assert(gateDecision({ ...gated, named: noActor, settled: noActor }) == Restart),
    assert(gateDecision({ ...gated, named: actor(1, AFailed, false), settled: noActor }) == Restart),
    assert(gateDecision({ ...gated, named: actor(1, ABlocked, true), settled: noActor }) == Restart),
    assert(gateDecision({ ...gated, named: actor(1, AOther, false), settled: noActor }) == Wait),
    assert(gateDecision({ ...gated, named: actor(1, AComplete, false) }) == Pass),
    step,
  })
  // An advisory re-review that is pending or failed never holds the gate (planProgress.ts:91-94): the settled verdict stands.
  pure val fixed1: Input = { ...fixOn1, fixers: Map(1 -> actor(6, AOther, true)) }
  run advisoryNeverHoldsTest = init.then(all {
    assert(gateDecision({ ...fixed1, named: actor(2, AOther, false) }) == Pass),
    assert(gateDecision({ ...fixed1, named: actor(2, AFailed, false) }) == Pass),
    assert(gateDecision({ ...fixOn1, named: actor(2, AOther, false) }) == Wait),   // before any fix run the pending reviewer is waited on
    step,
  })
  // Escalate (blocked or failed fix run) outranks fix, wait and the docs rows; fix outranks the wait on another chain's busy fix run.
  pure val two: Input = { ...gated, named: reviewerOf(1, true, Set(1, 2), true), settled: reviewerOf(1, true, Set(1, 2), true), hasVerdict: true, verdictAt: 5 }
  run escalateBeforeFixTest = init.then(all {
    assert(gateDecision(two) == Fix(Set(1, 2))),
    assert(gateDecision({ ...two, fixers: Map(1 -> actor(6, AOther, false)) }) == Fix(Set(2))),
    assert(gateDecision({ ...two, fixers: Map(1 -> actor(6, ABlocked, true)) }) == Escalate(FixBlocked)),
    assert(gateDecision({ ...two, fixers: Map(1 -> actor(6, AFailed, true)) }) == Escalate(FixFailed)),
    assert(gateDecision({ ...two, fixers: Map(1 -> actor(6, AOther, true), 2 -> actor(7, AOther, false)) }) == Wait),
    assert(gateDecision({ ...two, fixers: Map(1 -> actor(6, AOther, true), 2 -> actor(7, AComplete, false)) }) == DocsRepair),
    step,
  })
  // A fix run that never reported is absent: its branch is owed a fix run again (planProgress.ts:115, :128).
  run neverReportedIsAbsentTest = init.then(all {
    assert(gateDecision({ ...fixOn1, fixers: Map(1 -> { ...actor(6, ABlocked, false), never: true }) }) == Fix(Set(1))),
    assert(gateDecision({ ...fixOn1, fixers: Map(1 -> actor(6, AOther, true)) }) == Pass),
    step,
  })
  // Code fixes come from the original verdict alone: a later advisory verdict with more branches adds no fix (planProgress.ts:117-118).
  pure val rereview: Input = { ...fixOn1, fixers: Map(1 -> actor(6, AOther, true)), named: reviewerOf(7, true, Set(1, 2), false), settled: reviewerOf(7, true, Set(1, 2), false) }
  run originalVerdictOnlyTest = init.then(all {
    assert(routed(rereview) == Set(1) and gateDecision(rereview) == Pass),
    assert(routed({ ...rereview, original: noActor }) == Set(1, 2)),
    step,
  })
  // A finding tagged with a target branch that has no chain has no code carrier (planProgress.ts:126).
  pure val untagged: Input = { ...gated, chains: Set(1), targetBranches: Set(1, 2), named: reviewerOf(1, true, Set(2), false), settled: reviewerOf(1, true, Set(2), false) }
  run uncarriedTest = init.then(all {
    assert(gateDecision(untagged) == Escalate(Uncarried) and gateDecision({ ...untagged, independent: false }) == Fix(Set(1))),
    step,
  })
  // The docs rows (planProgress.ts:132-145): repair after the verdict, wait, blocked, and a failed repair escalates like a blocked one (planProgress.ts:135-136).
  run docsRowsTest = init.then(all {
    assert(gateDecision(withVerdict) == DocsRepair and gateDecision({ ...withVerdict, gateWriters: 0 }) == Escalate(NoWriter)),
    assert(gateDecision({ ...withVerdict, gateWriters: 2 }) == Escalate(MultiDocs)),
    assert(gateDecision({ ...withVerdict, writers: Map(9 -> wr) }) == Wait),
    assert(gateDecision({ ...withVerdict, writers: Map(9 -> { ...wr, blocked: true }) }) == Escalate(DocsBlocked)),
    assert(gateDecision({ ...withVerdict, writers: Map(9 -> { ...wr, failed: true }) }) == Escalate(DocsFailed)),
    assert(gateDecision({ ...withVerdict, writers: Map(9 -> { ...wr, settled: true }) }) == Pass),
    assert(gateDecision({ ...withVerdict, writers: Map(9 -> { ...wr, settled: true }), gateWriters: 2 }) == Escalate(MultiDocs)),
    // a writer from before the verdict is no repair; a replaced one gives way to its replacement
    assert(gateDecision({ ...withVerdict, writers: Map(3 -> { ...wr, id: 3, settled: true }) }) == DocsRepair),
    assert(gateDecision({ ...withVerdict, writers: Map(8 -> { ...wr, id: 8, replaces: 4, settled: true }, 9 -> { ...wr, replaces: 8 }) }) == Wait),
    step,
  })
}
