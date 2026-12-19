import { fixChains, gateDecision, type GateDecision } from "../plan/planProgress";
import { displayTarget, repairTarget, type GateTarget, type ReviewGate } from "../db/threadStore";
import { ACTION_ROOM } from "../reportLimits";
import { createReviewStart } from "../review/reviewStart";
import { terminal, type ManagedRow } from "../types";
import { clip } from "../core/text";
import { isReady, isWriter, type PlanWave } from "../plan/waveSchedule";
import { BUSY_STATUSES, MAX_NUDGE_LENGTH } from "./constants";
import { bounded } from "./exec";
import { forgeEnv, prHead } from "../forge/forge";
import type { Ctx } from "./context";
import { researcherNextLine } from "../research/researcher";
import { isEpicPlan } from "../plan/epic";

const REVIEW_IDLE_WAIT_MS = 60_000;

const REVIEW_IDLE_POLL_MS = 2_000;

const DESIGN_REVIEW_REFUSAL = "Design-only work is approved by the owner only: show the user the artboards and record their decision with chief_owner_approval.";

/** The waiting-on-user next-action line of a planner, or null when it is not waiting. */
function waitingLine(row: ManagedRow): string | null {
  if (row.waiting_on_user !== 1 || row.role !== "planner") return null;
  const id = row.thread_id;
  const file = row.plan_mode === "epic" ? "epic.md" : "facts.md";
  if (row.state === "active") {
    return `Planning: planner ${id} is asking the user its questions in @thread:${id}. If you have not told the user since its last report, tell them in one line that the discussion waits on them there; then end your turn. Do not poll, nudge or stop it: it has no timeout and its stall alerts are muted.`;
  }
  if (row.state === "blocked") {
    return `Its questions could not be asked in its thread. Read the full round in the ${file} named on its blocker's first line (the alert clips it), then call chief_escalate (threadId ${id}, request: that round verbatim with the recommended answers and @thread:${id}), write it under Need you, and ask the user to answer in that planner thread; the planner continues there. Do not answer them yourself.`;
  }
  return null;
}

export function createNextAction(ctx: Ctx) {
  const { bb, db, ledger, onSpecChain, planReview, planWavesFor, progress, reviewTargetsFor, schedule, settings, specWriters, store } = ctx;
  /** The plan's Spec Writer entries still owed: delegate the one missing writer or wait for a delegated one; the review gate waits for it. */
  function writersLine(planThreadId: string | null, pending: { wave: number; writer?: ManagedRow | null }[]): string {
    return pending.map(({ wave, writer }) => writer
      ? `wave ${wave}'s Spec Writer ${writer.thread_id} (${writer.state}) is not ready yet.`
      : `Every wave is ready: delegate the plan's one Spec Writer now — chief_delegate (planThreadId: ${planThreadId}, wave: ${wave}, kind: spec-writer) — which covers the Spec delta of every spec: true wave in its own side worktree and folds docs/ onto the branch; or go without it: chief_skip_specs (planThreadId: ${planThreadId}, reason).`).join(" ")
      + " The review gate waits for its ready report.";
  }

  /** On a spec-bearing chain, the routes for a wrong spec and for a Spec delta that cannot be built. */
  function specRoutes(row: ManagedRow): string {
    const plans = row.plan_thread_id ? planWavesFor(row.plan_thread_id).map((wave) => wave.path).join(", ") : "";
    return `If the spec is wrong: chief_delegate (replaces: ${row.thread_id}, kind: spec-writer) with the fix, with the docs items in the mission. If the Spec delta cannot be built: start a fresh chief_plan with ${plans ? `the plan files (${plans}), ` : ""}this blocked report (${ctx.host.commands.chief("inspect", row.thread_id)}), branch ${row.branch ?? "none"} and the done work in context, then delegate its wave 1 with replaces: ${row.thread_id}.`;
  }

  /** A blocked worker's in-place route: an environment or permission blocker is answered with the allowed step, not a fresh worker. */
  const inPlaceLine = (row: ManagedRow) => `If the blocker is an environment or permission problem (a blocked command, a dirty build-cache file, a needed permission), not a code, test or spec defect: answer it in place with chief_continue (threadId: ${row.thread_id}, instruction: the allowed step, at most ${MAX_NUDGE_LENGTH} characters); it keeps its worktree.`;

  /** Why a worker may not start a review now, or null. The review of a plan runs once, after every wave is ready. */
  function reviewRefusal(worker: ManagedRow): string | null {
    const block = progress.reviewBlock(worker);
    if (!block) return null;
    switch (block.kind) {
      case "design": return DESIGN_REVIEW_REFUSAL;
      case "superseded":
        return `${worker.thread_id} is superseded by ${block.latest.thread_id}. The plan's one review starts from the latest workers: chief_review (workerThreadId: ${block.latest.thread_id}) once every wave is ready.`;
      case "restack":
        return `Wave ${worker.plan_wave} of ${block.waves.length}: no review runs between waves. Wave ${block.next} is stacked on it and still builds on the old head: restack it first — chief_delegate (replaces: ${block.successor.thread_id}).`;
      case "restacked":
        return `Wave ${worker.plan_wave} of ${block.waves.length}: no review runs between waves. Wave ${block.next} was already restacked as ${block.successor.thread_id}; start the plan's one review from the latest chain-tip worker once every wave is ready.`;
      case "betweenWaves":
        return `Wave ${worker.plan_wave} of ${block.waves.length}: no review runs between waves. Delegate wave ${block.next}: ${block.waves[block.next - 1]!.path} — chief_delegate (planThreadId: ${worker.plan_thread_id}, wave: ${block.next}, replaces: ${worker.thread_id}).`;
      case "sideWriter":
        return `${worker.thread_id} is a Spec Writer: it never starts a review. The plan's one review starts from an implementation chain tip (chief_review) once every wave and every Spec Writer is ready.`;
      case "writers":
        return `One review covers the whole plan once the plan's Spec Writer is ready. ${writersLine(worker.plan_thread_id, block.writers)}`;
      case "unready":
        return `The review gate opens only on ready work; ${block.rows.map((row) => `${row.thread_id} (${row.state})`).join(", ")} ${block.rows.length > 1 ? "have" : "has"} no ready report. Wait for the ready report, or chief_continue (threadId: ${block.rows[0]!.thread_id}) to finish it, then start the review.`;
      case "pending":
        return `One review covers the whole plan once every wave is ready; wave(s) ${block.pending.join(", ")} of ${block.waves.length} are not ready yet. Wait for their ready reports (delegate any wave not delegated yet), then start the review.`;
    }
  }

  /** A ready chain-tip worker's waiting line while other waves of its plan are not ready yet, else null. */
  function waveWaitLine(row: ManagedRow): string | null {
    const waiting = progress.waitingOn(row);
    return waiting
      ? `Wave ${row.plan_wave} of ${waiting.waves.length} is ready; the one review of the whole plan waits until wave(s) ${waiting.pending.join(", ")} are ready. Do not review yet.`
      : null;
  }

  /** A ready worker's exact next call: the wave that builds on it (no review runs between
   * waves; a design-only wave first asks the owner to approve its artboards), nothing while
   * other waves are still unready (waveWaitLine), the one review of the whole plan once every
   * wave is ready (named once, on the plan's first reviewable tip, unless forAlert) — or, with no
   * plan link at all, its own review call. */
  function workerReadyNextStep(row: ManagedRow, forAlert = false): string | null {
    const line = workerReadyStepLine(row, forAlert);
    if (!line || !row.plan_thread_id || row.plan_wave == null || schedule.sideLane(row)) return line;
    // A chain stacked on this wave starts now that this worker is ready.
    const waves = planWavesFor(row.plan_thread_id);
    const stacked = schedule.undelegatedHeads(row.plan_thread_id, waves).undelegated.filter((m) => waves[m - 1]?.stackOn === row.plan_wave);
    return line + stacked.map((m) => ` Wave ${m} is stacked on this chain: run chief_forge_init (planThreadId: ${row.plan_thread_id}, wave: ${m}), then chief_delegate (planThreadId: ${row.plan_thread_id}, wave: ${m}).`).join("");
  }

  function workerReadyStepLine(row: ManagedRow, forAlert: boolean): string | null {
    const step = progress.readyStep(row, forAlert);
    if (!step) return null;
    switch (step.kind) {
      case "designNext":
        return `Design wave ${row.plan_wave} of ${step.waves.length} is ready: its artboards need the owner's approval before any code. Show the user the artboard names and screenshots from its report in this thread and ask for explicit approval. On approval, record it: chief_owner_approval (workerThreadId: ${row.thread_id}, approval: the user's exact words); the reply then names the call that delegates wave ${step.next}. On requested changes, delegate a fresh designer with chief_delegate (replaces: ${row.thread_id}) and the owner's feedback as its mission; it stays on wave ${row.plan_wave}. Never chief_review a design wave, and do not review between waves.`;
      case "designDone":
        return `Design wave ${row.plan_wave} of ${step.waves.length} is ready and nothing builds on it: its artboards need the owner's approval. Show the user the artboard names and screenshots from its report in this thread and ask for explicit approval. On approval: chief_owner_approval (workerThreadId: ${row.thread_id}, approval: the user's exact words), then chief_complete (threadId: ${row.thread_id}). Never chief_review it.`;
      case "designApproved":
        return step.next !== null
          ? `Design wave ${row.plan_wave} of ${step.waves.length} is approved by the owner. Delegate wave ${step.next}: ${step.waves[step.next - 1]!.path} — chief_delegate (planThreadId: ${row.plan_thread_id}, wave: ${step.next}, replaces: ${row.thread_id}); name the approved artboards in its mission. Never chief_review a design wave.`
          : `Design wave ${row.plan_wave} of ${step.waves.length} is approved by the owner. Complete it with chief_complete (threadId: ${row.thread_id}). Never chief_review it.`;
      case "restack":
        return `Wave ${row.plan_wave} of ${step.waves.length} is ready after its fix. Wave ${step.next} is stacked on it and still builds on the old head: once this worker is idle, restack it — chief_delegate (replaces: ${step.successor.thread_id}), with a mission to rebase ${step.successor.branch ?? `wave ${step.next}'s branch`} onto ${row.branch ?? "this branch"} and fix what the rebase breaks; the review's findings are attached automatically. Do not review between waves.`;
      case "nextWave":
        return `Wave ${row.plan_wave} of ${step.waves.length} is ready. Once it is idle, delegate wave ${step.next}: ${step.waves[step.next - 1]!.path} — chief_delegate (planThreadId: ${row.plan_thread_id}, wave: ${step.next}, replaces: ${row.thread_id}). Do not review between waves.`;
      case "unplannedWriter":
        return `Spec Writer ${row.thread_id} committed the docs. Once it is idle, delegate the worker to implement against them: chief_delegate (replaces: ${row.thread_id}, kind: worker${row.unplanned_reason ? `, unplannedReason: ${row.unplanned_reason}` : ""}). Do not review yet.`;
      case "waitWriters":
        return `Wave ${row.plan_wave} of ${step.waves.length} is ready; ${writersLine(row.plan_thread_id, step.pending)} Do not review yet.`;
      case "unplanned":
        return gateStartLine(row.thread_id);
      case "review": {
        // The review pins every wave's tip: an open Need you on any of them holds the call, whichever wave reported last.
        const held = ctx.openEscalationsForThreads(ctx.reviewThreadIds(row), row.chief_thread_id ?? undefined);
        return held.length ? ctx.escalationHoldLine(held) : gateStartLine(step.namer.thread_id);
      }
    }
  }

  const gateStartLine = (workerThreadId: string) => `Start the review gate: chief_review (workerThreadId: ${workerThreadId}). It starts one reviewer.`;

  /** The newest gate any row of the thread's replaces: chain belongs to, read-only. */
  function chainGate(threadId: string): ReviewGate | undefined {
    for (const id of ledger.taskChain(threadId)) { const gate = store.gateFor(id); if (gate) return gate; }
    return undefined;
  }
  const gateIsOpen = (gate: ReviewGate) => gate.targets.some((target) => store.get(target.threadId)?.state !== "complete");

  /** A writer belongs to a gate through repairs of repairs, but its chain stops at a row another gate names (a newer gate's fix and its repairs). */
  function inGate(gate: ReviewGate, chainIds: ReadonlySet<string>, threadId: string) {
    for (const link of ledger.taskChain(threadId)) {
      if (chainIds.has(link)) return true;
      if (store.gateFor(link) && store.gateFor(link)!.gate_key !== gate.gate_key) return false;
    }
    return false;
  }

  /** A row's review gate and its decision, or null when no gate names the row. An unplanned row that no gate names yet
   * belongs to its chain's open gate: a chat fix or Spec Writer that replaced a gate target. */
  function gateOf(row: ManagedRow): { gate: ReviewGate; decision: GateDecision<ManagedRow>; chains: GateTarget[] } | null {
    const chain = chainGate(row.thread_id);
    const gate = store.gateFor(row.thread_id) ?? (chain && !chain.plan_thread_id && gateIsOpen(chain) ? chain : undefined);
    if (!gate) return null;
    const ids = gate.targets.map((target) => target.threadId);
    const chainIds = new Set([...ids, ...gate.fixers.values()].flatMap((id) => ledger.taskChain(id)));
    const writers = store.all().filter((other) => isWriter(other.kind) && other.role === "worker"
      && (gate.plan_thread_id ? other.plan_thread_id === gate.plan_thread_id : inGate(gate, chainIds, other.thread_id)));
    // Only a plan whose chains are all unstacked has independent branches, each with its own fix run.
    const independent = !!gate.plan_thread_id && !planWavesFor(gate.plan_thread_id).some((wave) => wave.stackOn !== undefined);
    const chains = fixChains(gate, store.get, independent);
    const settledReviewer = ledger.newestVerdictReviewer(ids);
    // The original verdict is the one the gate's first fix run was admitted on: no fix run yet, the current verdict is it.
    const firstFix = Math.min(...[...gate.fixers.values()].map((id) => store.get(id)?.created_at ?? Infinity));
    const originalReviewer = Number.isFinite(firstFix) ? ledger.verdictReviewerAt(ids, firstFix) : undefined;
    const decision = gateDecision<ManagedRow>({
      gate, row: store.get, startRefusal: null, verdictAt: ledger.newestVerdictAt(ids)?.at ?? null, settledReviewer: settledReviewer ? store.get(settledReviewer) : undefined,
      originalReviewer: originalReviewer ? store.get(originalReviewer) : undefined, writers, chains, independent, terminal,
    });
    return { gate, decision, chains };
  }

  /** The one line every gate surface renders (next actions, alerts, roster, inspect, chief_complete refusals). */
  function gateLine(gate: ReviewGate, decision: GateDecision<ManagedRow>): string {
    const first = repairTarget(gate).threadId;
    const ids = gate.targets.map((target) => target.threadId);
    const reviewer = gate.reviewer_thread_id ? store.get(gate.reviewer_thread_id) : undefined;
    const who = reviewer ? `reviewer ${reviewer.thread_id}` : "the reviewer";
    const verdictRef = reviewer ? `${who}${reviewer.verdict_path ? ` (verdict: ${reviewer.verdict_path})` : ` (${ctx.host.commands.chief("inspect", reviewer.thread_id)})`}` : who;
    switch (decision.kind) {
      case "start": return gateStartLine(first);
      case "block": return decision.refusal;
      case "restart": {
        const blocked = decision.blocked.map((side) => ` Reviewer ${side.thread_id} is blocked: ${clip(side.blocker ?? "", 200)}; fix its environment first, and escalate to the user if you cannot.`).join("");
        return `The review gate's reviewer is missing, failed or blocked.${blocked} Run chief_review (workerThreadId: ${first}) again: it starts only the reviewer.`;
      }
      case "wait": return `The review gate is waiting on ${decision.who.map((side) => `${side.role === "reviewer" ? "reviewer" : side.kind ?? "worker"} ${side.thread_id} (${side.state})`).join(", ")}. Wait for their reports.`;
      case "fix": {
        // A listed chain with a replaces other than its target is a fix run that never reported: it is replaced, not the target.
        const count = `${decision.codeFindings} blocking code finding${decision.codeFindings > 1 ? "s" : ""}`;
        const total = (chain: typeof decision.chains[number]) => `${chain.findings.length} finding${chain.findings.length > 1 ? "s" : ""}`;
        const call = (chain: typeof decision.chains[number]) => `chief_delegate (replaces: ${chain.replaces}, kind: worker)`;
        if (decision.required === 1) return `The review gate needs a fix: ${verdictRef} has ${count}. Delegate the gate's fix run: ${call(decision.chains[0]!)}; its brief carries the verdict and the findings. Its ready run passes the gate.`;
        const line = (ref: string, calls: string[]) => `The review gate needs a fix run on ${decision.required} branches: ${ref} has ${count}. Delegate the runs still missing, all in this turn: ${calls.join("; ")}. Each brief carries the verdict and only its branch's findings. The gate passes once every fix run is ready, not on these alone.`;
        // The alert clips a long line: every complete call stays, and the branch names and the verdict path go first.
        const full = line(verdictRef, decision.chains.map((chain) => `${call(chain)} for branch ${chain.branch} (${total(chain)})`));
        return full.length <= ACTION_ROOM ? full : line(who, decision.chains.map((chain) => `${call(chain)} (${total(chain)})`));
      }
      case "docsRepair":
        return `The review gate's code passed, but ${verdictRef} has docs findings: chief_delegate (replaces: ${decision.replaces.thread_id}, kind: spec-writer) with them as its mission, then wait for its ready report.`;
      case "escalate": return `The review gate cannot pass on its own: ${decision.why}. Escalate to the user.`;
      case "pass": {
        // An implementation-lane Spec Writer that replaced a target completes on this pass too.
        const writers = store.all().filter((other) => other.role === "worker" && isWriter(other.kind) && !schedule.sideLane(other) && !terminal(other.state)
          && inGate(gate, new Set(ids), other.thread_id)).map((other) => other.thread_id);
        const completes = [...ids.filter((id) => store.get(id)?.state !== "complete"), ...writers].map((id) => `chief_complete (threadId: ${id})`).join("; ");
        // The advisory re-review asked for changes: they do not reopen the passed gate. Advisory means the reviewer launched after the fix run
        // (a replacement initial reviewer predates it and keeps the plain line). The chat-fix call needs the fix run's open PR; a branch-only gate has none.
        const fixers = [...gate.fixers.values()].flatMap((id) => store.get(id) ?? []);
        const newest = fixers.reduce<ManagedRow | undefined>((best, other) => (!best || other.created_at > best.created_at ? other : best), undefined);
        if (newest && reviewer?.verdict === "request_changes" && reviewer.created_at > newest.created_at) {
          const open = fixers.filter((fixer) => fixer.pr_url);
          const chat = open.length ? ` Optional, after completing, only while its pull request is open and unmerged: ${open.map((fixer) => `chief_delegate (replaces: ${fixer.thread_id}, kind: worker)`).join(" or ")} with the findings${ids.length > 1 ? "; for another target's findings use replaces: that target, one of the ids above" : ""}.` : "";
          return `The review gate passed on fix run${fixers.length > 1 ? "s" : ""} ${fixers.map((fixer) => fixer.thread_id).join(", ")}. ${verdictRef}, the advisory re-review, requested changes: advisory, they reopen nothing. Next: ${completes}.${chat}`;
        }
        return `The review gate passed. Complete ${ids.length > 1 ? "each target" : "it"}: ${completes}; each marks its pull request ready.`;
      }
    }
  }

  /** Why a planner's waves may not be forge-initialised or delegated yet, naming the one next call; null when they may. */
  function planReviewRefusal(planner: ManagedRow): string | null {
    const P = planner.thread_id;
    const { review } = planReview.status(planner);
    if (review.kind === "inReview") return `Plan ${P} is in its one advisor review (${review.advisor.thread_id}): wait for ${review.advisor.thread_id}'s report before chief_forge_init or chief_delegate.`;
    if (review.kind !== "changes") return null;
    const { by, busy } = review;
    if (review.delivered && by) return `Plan ${P} was revised by ${by.thread_id}: delegate ${by.thread_id}'s waves instead.`;
    if (busy) return `Plan ${P} is being revised by ${busy.thread_id}: wait for ${busy.thread_id}'s ready alert, then delegate ${busy.thread_id}'s waves.`;
    return `The advisor requested changes to plan ${P}: chief_plan (revises: ${P}, title, mission: revise per the advisor) — the plugin attaches the plan files and the advice; delegate the revision's waves when its ready alert arrives; it gets no second review.`;
  }

  const missingReportLine = (row: ManagedRow) => `Finished its turn without a chief_report. Inspect it with chief_inspect (threadId: ${row.thread_id}), then chief_continue it asking for its chief_report, or decide yourself.`;

  /** A chain owner's held route: the plan's deliver, consult or complete call. A planner that went ready -> active -> idle without a new report still holds it. */
  function plannerRoute(P: ManagedRow): string | null {
    if (!planReview.hasResult(P)) return null;
    const refusal = planReviewRefusal(P);
    if (refusal) return refusal;
    if (planReview.status(P).review.kind === "unadvised") return `The advisor review of plan ${P.thread_id} did not report: chief_consult (planThreadId: ${P.thread_id}) again, or escalate to the user.`;
    const waves = planWavesFor(P.thread_id);
    const { heads, undelegated, waiting } = schedule.undelegatedHeads(P.thread_id, waves);
    const waitingLine = waiting.length ? ` Waves ${waiting.join(", ")} are stacked and start once their parent wave is ready.` : "";
    if (!undelegated.length) return waiting.length ? waitingLine.trim() : null;
    if (heads.length === 1) {
      return `Delegate wave 1 now: run chief_forge_init (planThreadId: ${P.thread_id}, wave: 1), then chief_delegate (planThreadId: ${P.thread_id}, wave: 1). The plugin supplies its plan file; do not read the plan. Escalate to the user only for a genuine product or scope open question the planner named.${waitingLine}`;
    }
    return `Delegate wave${undelegated.length > 1 ? "s" : ""} ${undelegated.join(", ")} now, in parallel — for each wave run chief_forge_init (planThreadId: ${P.thread_id}, wave: N), then chief_delegate (planThreadId: ${P.thread_id}, wave: N), all in this turn. Each of these is an independent chain head and gets its own task title, branch, PR and worktree from its plan base (chief_forge_init derives it; omit base); its later waves continue that chain with replaces: the chain's latest worker, never a worker of another chain. The plugin supplies each plan file; do not read the plans. Escalate to the user only for a genuine product or scope open question the planner named.${waitingLine}`;
  }

  const blockedLine = (row: ManagedRow) => `Blocked: ${clip(row.blocker ?? "", 200)} — decide or escalate to the user.`;

  /** Every planner and plan-advisor row's line (an epic planner's own route first). planReview.owner names the chain's one owner: only it renders a line in Pending, any chain row renders the owner's line in an alert.
   * A busy owner waits; a held result (deliver, consult or complete route) comes before the missing-Report recovery. */
  function planChainAction(row: ManagedRow, forAlert: boolean): string | null {
    // An epic planner and its advisor have no plan chain: epic.md becomes issues through chief_epic.
    if (planReview.reviewsEpic(row)) {
      const P = row.plan_thread_id;
      const held = P ? ctx.openEscalationsForThread(P, row.chief_thread_id ?? undefined) : [];
      if (held.length && (row.state === "ready" || row.state === "blocked")) return ctx.escalationHoldLine(held);
      if (row.state === "ready" || row.state === "blocked") return `The advisor reviewed epic planner ${P}'s epic.md. Relay its full report to the planner: chief_continue (threadId: ${P}) with the advisor's findings${row.report_path ? ` (${row.report_path})` : ""}; the planner corrects epic.md and asks the user to approve it.`;
      return null;
    }
    if (isEpicPlan(row)) {
      const id = row.thread_id;
      const waiting = waitingLine(row);
      if (waiting) return waiting;
      if (row.state === "blocked") return blockedLine(row);
      if (row.state === "ready") return `The user approved epic.md. Create the epic issues: chief_epic (planThreadId: ${id}). Then give the user the epic link and complete the planner ${id}.`;
      if (row.plan_review === "requested") return `epic.md is complete. Start its one advisor review: chief_consult (planThreadId: ${id}).`;
      if (row.plan_review === "required") return `The advisor is reviewing planner ${id}'s epic.md: wait for its report, then relay it with chief_continue.`;
      return null;
    }
    const chain = planReview.owner(row);
    if (!chain.owner || (!forAlert && chain.owner !== row.thread_id)) return null;
    const owner = store.get(chain.owner);
    // An advisor or revision reports for a chain whose owner waits on the owner's answer: the owner's hold covers the chain.
    if (owner && owner.thread_id !== row.thread_id && !terminal(owner.state)) {
      const held = ctx.openEscalationsForThread(owner.thread_id, owner.chief_thread_id ?? undefined);
      if (held.length) return ctx.escalationHoldLine(held);
    }
    // A planner asking the user its research decisions (active or blocked) waits on the user, not on Chief.
    if (owner && (chain.kind === "planning" || chain.kind === "revising" || chain.kind === "advising")) {
      const waiting = waitingLine(owner);
      if (waiting) return waiting;
    }
    if (!owner || BUSY_STATUSES.has(owner.state)) return null;
    // A delivered revision keeps its held completion route once idle, failed or stopped: a second revision is refused.
    if (chain.kind === "revised") return plannerRoute(owner);
    if (owner.state === "failed") return null;
    switch (chain.kind) {
      case "planning":
      case "revising":
      case "advising":
        if (owner.state === "blocked") {
          return chain.kind === "revising" ? `Blocked: ${clip(owner.blocker ?? "", 200)} — decide or escalate to the user, then chief_plan (revises: ${owner.replaces_thread_id}) with the decision in context; it gets no review.` : blockedLine(owner);
        }
        return ctx.turnMissingReport(owner) ? missingReportLine(owner) : null;
      case "revise": {
        const line = planReviewRefusal(owner);
        const { decider } = chain;
        if (!line) return null;
        return decider?.last_report_state === "blocked"
          ? `Plan advisor blocked: ${clip(decider.blocker ?? "", 200)}. That was the plan's one review: escalate to the user if it names a product decision, then ${line}`
          : line;
      }
      case "consult":
      case "approved":
      case "plan":
        return owner.state === "blocked" ? blockedLine(owner) : plannerRoute(owner);
    }
  }

  /** A row's single pending call, reused identically in the report intake's alert and
   * chief_roster's Pending block so the two surfaces never disagree. Purely a
   * function of already-persisted row state — no new columns, no new tracking. */
  function nextAction(row: ManagedRow, forAlert = false): string | null {
    // An open Need you holds its thread: no imperative call renders until the owner's answer is recorded.
    if (!terminal(row.state)) {
      const own = ctx.openEscalationsForThread(row.thread_id, row.chief_thread_id ?? undefined);
      if (own.length) return ctx.escalationHoldLine(own);
    }
    if (row.role === "planner" || (row.role === "advisor" && row.plan_thread_id)) return planChainAction(row, forAlert);
    // A gate target or actor renders the gate's one line: on the gate's display target, and on any row in an alert.
    const gated = (row.role === "worker" || row.role === "reviewer") && row.state !== "complete" ? gateOf(row) : null;
    if (gated) {
      const shows = forAlert || displayTarget(gated.gate, (id) => store.get(id)?.state) === row.thread_id;
      // An open Need you on any target or actor holds the whole gate line.
      const held = ctx.openEscalationsForGate(gated.gate, row.chief_thread_id ?? undefined);
      if (held.length) return shows ? ctx.escalationHoldLine(held) : null;
      return shows ? gateLine(gated.gate, gated.decision) : null;
    }
    // A chat fix run gets no review: its own green run completes it.
    if (row.fix_run === "chat" && row.state === "blocked") return `Chat fix run ${row.thread_id} is blocked: ${clip(row.blocker ?? "", 200)}. Escalate to the user.`;
    if (row.fix_run === "chat" && row.state === "ready") return `Chat fix run ${row.thread_id} is ready. Complete it: chief_complete (threadId: ${row.thread_id}); it marks the pull request ready. No review.`;
    if (row.state === "blocked" && row.role === "worker") {
      if (isWriter(row.kind)) {
        return `Spec Writer blocked: ${clip(row.blocker ?? "", 200)}. ${inPlaceLine(row)} Retry it with the fix: chief_delegate (replaces: ${row.thread_id}, kind: spec-writer); a docs/ fold conflict on the branch takes the same route${schedule.sideLane(row) ? ` (the retry gets a fresh worktree from ${row.branch})` : ""}. ${row.plan_thread_id && schedule.sideLane(row) ? "The retry gets this wave's `## Docs needed` items with the blocker; one repair per wave, not separate fix and fold writers. " : ""}If the Spec delta cannot be written: start a fresh chief_plan with ${row.plan_thread_id ? `the plan files (${planWavesFor(row.plan_thread_id).map((wave) => wave.path).join(", ")}), ` : ""}this blocked report (${ctx.host.commands.chief("inspect", row.thread_id)}), branch ${row.branch ?? "none"} and the done work in context, then delegate its wave 1 with replaces: ${row.thread_id}, kind: spec-writer.`;
      }
      if (onSpecChain(row)) return `Blocked: ${clip(row.blocker ?? "", 200)} — decide or escalate to the user. ${inPlaceLine(row)} ${specRoutes(row)}`;
    }
    if (row.role === "researcher") {
      const line = researcherNextLine(row);
      if (line) return line;
    }
    if (row.state === "blocked") return `${blockedLine(row)}${row.role === "worker" ? ` ${inPlaceLine(row)}` : ""}`;
    // A design wave that went ready -> active -> idle without a new report still holds its ready report: chief_owner_approval admits it, so Pending shares its route.
    // That approved-design route (#296) is authoritative and comes before the missing-Report recovery. Recovery here covers worker rows (Worker, Designer, Spec Writer); plan-chain rows recover in planChainAction.
    const heldDesign = row.state === "idle" && isReady(row) && schedule.isDesignWave(row);
    if (row.role === "worker" && !heldDesign && ctx.turnMissingReport(row)) return missingReportLine(row);
    if (row.state !== "ready" && !heldDesign) return null;
    if (row.role === "worker") return workerReadyNextStep(row, forAlert);
    if (row.role === "advisor") {
      const advised = row.worker_thread_id ? store.get(row.worker_thread_id) : undefined;
      return `The advisor changed nothing. Decide the next step yourself: hand its advice to a fresh worker with ${advised ? ctx.replacesCall(advised) : row.worker_thread_id ? `chief_delegate (replaces: ${row.worker_thread_id})` : `${planCall()} with the advice, then chief_delegate its waves with planThreadId and wave (or chief_delegate with unplannedReason)`} with the advice in its context (its advice: ${row.report_path ?? ctx.host.commands.chief("inspect", row.thread_id)}), or escalate to the user if it names a genuine decision.`;
    }
    // A reviewer outside any gate: a branch review, or a legacy worker review whose targets now go through the gate.
    if (row.role !== "reviewer" || !row.verdict) return null;
    if (row.worker_thread_id) return `Reviewer ${row.thread_id} predates the review gate. ${gateStartLine(row.worker_thread_id)}`;
    return row.verdict === "approve"
      ? `The reviewer approves. chief_complete (threadId: ${row.thread_id}), then mark the pull request ready yourself (no worker owns it). Nits listed with an approve are optional.`
      : `The reviewer requires changes, and no managed worker owns branch ${row.branch}.${row.regression ? " The reviewer reports this change introduced a new problem; make the fix's brief name it." : ""} Hand the fix to a fresh worker with the findings in its context: chief_delegate (branch: ${row.branch}${row.pr_url ? `, prUrl: ${row.pr_url}` : ""}, unplannedReason: <why no plan is needed>), or first ${planCall(row.branch)} with the findings, then chief_delegate its waves with planThreadId and wave. Then chief_complete this review. Escalate if the disagreement is a genuine decision.`;
  }

  /** The chief_plan call that plans the next step, on the branch when there is one. */
  const planCall = (branch?: string | null) => `chief_plan${branch ? ` (branch: ${branch})` : ""}`;

  /** Live status of a worker. When its row is already ready, waits up to REVIEW_IDLE_WAIT_MS
   * for its turn to end: the ready alert is sent from inside the worker's chief_report call,
   * so that turn is still ending when Chief acts on it. A worker that has not reported is not waited on. */
  async function waitIdleAfterReport(worker: ManagedRow) {
    let live = await ctx.host.threads.get(worker.thread_id);
    // ponytail: polls; defer the alert to thread.idle if a minute is not enough.
    for (const deadline = Date.now() + REVIEW_IDLE_WAIT_MS; worker.state === "ready" && BUSY_STATUSES.has(live.status) && Date.now() < deadline;) {
      await new Promise((resolve) => setTimeout(resolve, REVIEW_IDLE_POLL_MS));
      live = await ctx.host.threads.get(worker.thread_id);
    }
    return live;
  }

  /** Throws the busy-worker refusal, counting it as a timing race for bb chief stats. */
  function busyRejection(worker: ManagedRow, status: string, before: string): never {
    store.countBusyRejection(worker.thread_id);
    throw new Error(`Worker ${worker.thread_id} is ${status}; wait until it is idle before ${before}.`);
  }

  const { startReview, startBranchReview } = createReviewStart<ManagedRow>({
    db, store, ledger, managedSpawn: ctx.managedSpawn, controlsThread: (...a) => ctx.controlsThread(...a), permissionModeFor: ctx.permissionModeFor,
    chiefPermissionMode: async (chiefThreadId) => (await ctx.host.threads.defaults(chiefThreadId).catch(() => null))?.permissionMode ?? null,
    drawHelperModels: (hostId, projectId, count) => ctx.pickPoolModels("reviewer", hostId, projectId, count),
    refundPoolModels: (picks) => ctx.refundPoolModels(picks),
    recordReviewModel: (row, detail) => ctx.observe.event("review_model", row, detail),
    plan: {
      reviewRefusal, reviewTargetsFor, planWavesFor, specWriters, taskWriters: ctx.taskWriters, planBaseOf: ctx.planBaseOf,
      chainGate: (threadId) => { const gate = chainGate(threadId); return gate && { gate, open: !gate.plan_thread_id && gateIsOpen(gate) }; },
      // A reviewer that ended its turn without a chief_report gets the no-report recovery; any other gate state gets the gate's own line.
      nextLine: (gate) => {
        const reviewer = store.get(gate.reviewer_thread_id ?? "");
        if (reviewer && ctx.turnMissingReport(reviewer)) return missingReportLine(reviewer);
        const gated = gateOf(store.get(repairTarget(gate).threadId)!)!;
        return gateLine(gated.gate, gated.decision);
      },
      fixMissing: (gate) => gateOf(store.get(repairTarget(gate).threadId)!)?.decision.kind === "fix",
      reviewerBusy: async (threadId) => BUSY_STATUSES.has((await ctx.host.threads.get(threadId)).status),
    },
    host: {
      settledLive: async (worker) => {
        const live = await waitIdleAfterReport(worker);
        if (BUSY_STATUSES.has(live.status)) busyRejection(worker, live.status, "starting a review");
        return live;
      },
      projectPath: ctx.projectPath,
      projectHost: ctx.projectHost,
      environmentHost: ctx.environmentHostId,
      commands: ctx.host.commands,
      localPath: async (environmentId) => {
        try {
          const environment = await bounded(() => ctx.host.environments.get(environmentId), ctx.CLEANUP_READ_MS);
          const local = environment.hostId === (await bounded(() => ctx.host.machines.primaryId(), ctx.CLEANUP_READ_MS));
          return local && environment.path ? environment.path : null;
        } catch (error) {
          bb.log.warn(`Could not read environment ${environmentId}: ${String(error)}`);
          return null;
        }
      },
      checkoutSkip: (...a) => ctx.checkoutHostSkip(...a),
      recordedCommands: (...a) => ctx.recordedCommands(...a),
      writeFile: (...a) => ctx.writeStorageFile(...a),
      writeArtifact: (...a) => ctx.writeArtifact(...a),
      alertChief: (...a) => ctx.alertChief(...a),
      logError: (message) => bb.log.error(message),
    },
    forge: { head: prHead },
    git: { env: forgeEnv },
  });
  return { busyRejection, gateLine, gateOf, gateStartLine, nextAction, planReviewRefusal, startBranchReview, startReview, waitIdleAfterReport, waveWaitLine, workerReadyNextStep };
}

