import { DOCS_WORK_FILE, advisorBrief, plannerBrief, resolveDelegation, workerBrief } from "../research/delegationBrief";
import { MAX_CARRIED_FAILS, sectionOf } from "../report/reportIntake";
import { isWriter } from "../plan/waveSchedule";
import { neverReported } from "../plan/planProgress";
import { worktreeEnvironment } from "../research/managedSpawn";
import { heavySlotCount } from "../research/heavySlots";
import { isReady, isSettled } from "../plan/waveSchedule";
import { repairTarget, type ReviewGate } from "../db/threadStore";
import { CONTINUE_REMINDERS, planAdmissions, planOnly } from "../core/roles";
import { type FailEntry, type ManagedRow, type ModelSelection, type ReportFinding, terminal } from "../types";
import { clip } from "../core/text";
import { isEpicPlan, loadEpicRules, parseEpic } from "../plan/epic";
import { MAX_RESULT_LENGTH } from "./constants";
import { prMerged } from "../forge/forge";
import { z } from "zod";
import { consultParams, delegateParams, logParams, planParams } from "../tools/shapes";
import { BUSY_STATUSES, MAX_NUDGE_LENGTH } from "./constants";
import type { HostThread } from "../host/port";
import type { Ctx } from "./context";

/** chief_continue calls per stall episode that re-arm the stall clock; later ones still deliver the nudge but leave the alert schedule alone. A report resets the count. */
const MAX_STALL_RESETS = 2;

const MAX_LOG_READ = 30;

export function createDelegation(ctx: Ctx) {
  const { bb, coexists, db, latestSideWriter, latestWorker, ledger, planWavesFor, plans, progress, reviewerFails, schedule, store } = ctx;
  /** A read-only role's environment: a fresh worktree on `branch` when it names one, else the project default. */
  async function readerEnvironment(projectId: string, branch?: string) {
    return branch ? worktreeEnvironment(await ctx.projectHost(projectId), branch) : { type: "project-default" as const };
  }

  /** A plan is read-only work in the project-default environment — its own worktree in projects whose default is a worktree, else the project checkout; with a branch, a fresh worktree on it. Nothing is implemented until Chief delegates. */
  /** The explicit Research helper pick, cooldown-checked; null when none is stored, so the helpers reuse the caller's resolved execution. */
  const helperExecution = async (hostId: string | null, projectId: string) =>
    hostId && ctx.readRoleModel(hostId, "research-helper") ? ctx.spawnExecution("research-helper", hostId, projectId) : null;

  async function startPlan(params: z.infer<typeof planParams>, callerThreadId?: string | null) {
    const { chief, projectId } = await ctx.owningChief(callerThreadId);
    const epicRules = params.mode === "epic" ? loadEpicRules() : undefined;
    if (params.mode === "epic" && epicRules === undefined) {
      throw new Error("chief_plan did not start: epic mode needs the plugin's epic rules file epic-rules.md (dist/prompts/epic-rules.md or src/prompts/epic-rules.md), which is missing. Reinstall or rebuild the plugin.");
    }
    const revision = params.revises ? revisionInput(params.revises, chief.thread_id) : undefined;
    // A revision keeps the binding its original planner had; every refusal below runs before any freshen or spawn.
    const revised = params.revises ? store.get(params.revises) : undefined;
    const architectThreadId = params.architectThreadId ?? revised?.research_thread_id ?? undefined;
    let design: { architectThreadId: string; designPath: string; factsPath: string } | undefined;
    let researchReportSeq: number | null = null;
    if (revised?.research_thread_id) {
      // A revision reads only the exact snapshots its original plan was bound to.
      const bound = await approvedDesign(revised.research_thread_id, revised.research_report_seq, projectId);
      revision!.factsPath = bound.factsPath;
      if (bound.designPath) revision!.designPath = bound.designPath;
      researchReportSeq = revised.research_report_seq;
    } else if (architectThreadId) {
      const architect = store.get(architectThreadId);
      if (!architect || architect.role !== "architect" || !ctx.controlsThread(architect, chief.thread_id)) throw new Error(`No managed Architect ${architectThreadId} for this Chief.`);
      if (architect.last_report_state !== "ready" || (architect.state !== "ready" && architect.state !== "complete")) {
        throw new Error(`Architect ${architectThreadId} has no approved design yet: its last report is ${architect.last_report_state ?? "missing"}; wait for its ready report.`);
      }
      // bindDesign refuses a missing or empty design.md: the file is the Design signal.
      const bound = await bindDesign(architect, projectId);
      researchReportSeq = architect.report_seq;
      design = { architectThreadId, designPath: bound.designPath, factsPath: bound.factsPath };
    }
    // A revision stays on the branch its original planner read.
    const branch = params.branch ?? revised?.branch ?? undefined;
    const hostId = (await ctx.projectHostId(projectId)) ?? null;
    const prepared = await ctx.managedSpawn.prepare(projectId, { role: "planner", hostId });
    const { providerId } = prepared.execution;
    // One snapshot of Chief's mode for the planner and a helper on another provider, as startArchitect does.
    const chiefMode = (await ctx.host.threads.defaults(chief.thread_id).catch(() => null))?.permissionMode ?? null;
    const permissionMode = await ctx.permissionModeFor(chief.thread_id, hostId, projectId, providerId, chiefMode);
    const research = !design && !revision;
    const helper: Partial<ModelSelection> = research ? (await helperExecution(hostId, projectId)) ?? prepared.execution : prepared.execution;
    const helperPermissionMode = helper.providerId === providerId ? permissionMode : await ctx.permissionModeFor(chief.thread_id, hostId, projectId, helper.providerId, chiefMode);
    const title = epicRules !== undefined ? `Epic · ${params.title.replace(/^Epic · /, "")}` : `Plan · ${params.title.replace(/^Plan · /, "")}`;
    const prompt = plannerBrief({
      title: params.title, chiefThreadId: chief.thread_id, mission: params.mission, context: params.context,
      revision, branch, design, ...(epicRules !== undefined ? { epic: { rules: epicRules, maxResultLength: MAX_RESULT_LENGTH } } : {}), commands: ctx.host.commands, helperExecution: helper, helperPermissionMode,
    });
    const warning = branch ? null : await ctx.freshenChiefCheckout(chief, "planner");
    const thread = await ctx.managedSpawn.launch(prepared,
      { projectId, environment: await readerEnvironment(projectId, branch), title, prompt, extra: permissionMode ? { permissionMode } : {} },
      { role: "planner", chiefThreadId: chief.thread_id, replacesThreadId: params.revises ?? null, researchThreadId: architectThreadId ?? null, researchReportSeq, architectMode: params.mode ?? null, ...(branch ? { branch } : {}) },
      // Earlier revision attempts that failed or stopped are superseded atomically with the new one.
      params.revises ? (newId) => {
        const now = Date.now();
        for (const earlier of ctx.planReview.revisions(params.revises!).all) {
          if (earlier.thread_id !== newId && !BUSY_STATUSES.has(earlier.state) && !terminal(earlier.state)) store.completeSuperseded(earlier.thread_id, now);
        }
      } : undefined);
    return { threadId: thread.id, title, projectId, ...(warning ? { warning } : {}) };
  }

  /** A write-once snapshot artifact of `ownerId`: an existing one is reused and never rewritten; else `source` is written once. A failed read never looks like "absent". */
  async function snapshot(ownerId: string, projectId: string, name: string, source: () => Promise<string>) {
    const existing = await ctx.readArtifactIfPresent(ownerId, projectId, name).catch((error) => {
      throw new Error(`Could not read ${name} for ${ownerId} (${String((error as Error)?.message ?? error).slice(0, 200)}); nothing was started. Retry.`);
    });
    if (existing) return existing;
    const text = await source();
    return { path: await ctx.writeArtifact(ownerId, projectId, name, text), text };
  }

  /** A planner's facts.md text, refused when missing, empty or over 40,000 characters. */
  async function plannerFacts(plannerId: string) {
    const text = await ctx.readStorageFile(plannerId, "facts.md");
    if (!text?.trim()) throw new Error(`planner ${plannerId}'s facts.md is missing or empty; write the fact report to facts.md in your storage folder first.`);
    if (text.length > 40_000) throw new Error(`planner ${plannerId}'s facts.md is ${text.length} characters, over the 40,000 limit; shorten it.`);
    return text;
  }

  /** The user-approved design bound to a plan: write-once snapshots of design.md and the full ready result, keyed by the architect's
   * ready report, in its Chief artifact dir. An existing snapshot is reused and never rewritten, so the design cannot change under a plan. */
  async function bindDesign(architect: ManagedRow, projectId: string) {
    const id = architect.thread_id;
    const designSnap = await snapshot(id, projectId, `design-approved-r${architect.report_seq}.md`, async () => {
      const text = await ctx.readStorageFile(id, "design.md");
      if (!text?.trim()) throw new Error(`Architect ${id}'s design.md is missing or empty; it cannot be planned.`);
      if (text.length > 40_000) throw new Error(`Architect ${id}'s design.md is ${text.length} characters, over the 40,000 limit; ask it to shorten the design.`);
      return text;
    });
    const factsSnap = await snapshot(id, projectId, `facts-approved-r${architect.report_seq}.md`, async () => {
      if (!architect.result?.trim()) throw new Error(`Architect ${id}'s ready report has no result (fact report).`);
      return architect.result;
    });
    return { designPath: designSnap.path, factsPath: factsSnap.path, designText: designSnap.text };
  }

  /** A plan's bound snapshots of ready report `seq`: design and facts for an Architect binding; facts only for a planner bound to itself,
   * recreated once from that planner's facts.md when intake's write failed. Never reads design.md. Missing or unreadable refuses. */
  async function approvedDesign(boundId: string, seq: number | null, projectId: string): Promise<{ factsPath: string; designPath?: string; designText?: string }> {
    if (seq == null) throw new Error(`The plan's design binding to ${boundId} has no ready report; nothing was started.`);
    const missing = (name: string) => async (): Promise<string> => { throw new Error(`The approved design snapshot ${name} of architect ${boundId} is missing; nothing was started.`); };
    const factsName = `facts-approved-r${seq}.md`;
    if (store.get(boundId)?.role === "planner") {
      const facts = await snapshot(boundId, projectId, factsName, () => plannerFacts(boundId));
      return { factsPath: facts.path };
    }
    const designName = `design-approved-r${seq}.md`;
    const designSnap = await snapshot(boundId, projectId, designName, missing(designName));
    const factsSnap = await snapshot(boundId, projectId, factsName, missing(factsName));
    return { designPath: designSnap.path, factsPath: factsSnap.path, designText: designSnap.text };
  }

  /** chief_plan revises: P is allowed only once P's one review asked for changes and no revision is in or working; returns the revision brief input. */
  function revisionInput(plannerId: string, chiefThreadId: string): NonNullable<Parameters<typeof plannerBrief>[0]["revision"]> {
    const planner = store.get(plannerId);
    if (!planner || planner.role !== "planner" || !ctx.controlsThread(planner, chiefThreadId)) throw new Error(`No managed planner ${plannerId} for this Chief.`);
    const refusal = ctx.planReview.revisionRefusal(planner);
    if (refusal.kind !== "ok") {
      switch (refusal.kind) {
        case "isRevision": throw new Error(`${plannerId} is already the revision of ${planner.replaces_thread_id}; a revision gets no review — delegate its waves.`);
        case "notChanges": throw new Error(ctx.planReviewRefusal(planner) ?? `Plan ${plannerId} needs no revision: only a plan whose one advisor review asked for changes is revised. Delegate it.`);
        case "delivered": throw new Error(`Plan ${plannerId} was revised by ${refusal.by?.thread_id ?? "an earlier revision"}: delegate ${refusal.by?.thread_id ?? "its"} waves.`);
        case "busy": throw new Error(`Plan ${plannerId} is being revised by ${refusal.by.thread_id}: wait for ${refusal.by.thread_id}.`);
      }
    }
    const { decider } = refusal;
    const blocked = decider.last_report_state === "blocked";
    return {
      plannerThreadId: plannerId,
      planPaths: planWavesFor(plannerId).map((wave) => wave.path),
      advisorThreadId: decider.thread_id,
      advisorReportPath: decider.report_path,
      advisorSummary: decider.summary ?? (decider.result ? clip(decider.result, 800) : null),
      ...(blocked ? { blocker: decider.blocker, recommendation: decider.recommendation } : {}),
    };
  }

  async function startConsult(params: z.infer<typeof consultParams>, callerThreadId?: string | null) {
    const { chief, projectId } = await ctx.owningChief(callerThreadId);
    if (isEpicPlan(store.get(params.planThreadId))) return startEpicConsult(params, params.planThreadId, chief.thread_id, projectId);
    return startPlanConsult(params, params.planThreadId, chief.thread_id, projectId);
  }

  /** A write-once snapshot `<name>` of an epic planner's live epic.md, in its Chief artifact dir: an existing one is reused, never rewritten.
   * The live file must exist and parse before a new snapshot is written. Returns the snapshot path and its parsed epic. */
  async function epicSnapshot(planner: ManagedRow, projectId: string, name: string) {
    const id = planner.thread_id;
    const existing = await ctx.readArtifactIfPresent(id, projectId, name).catch((error) => {
      throw new Error(`Could not read ${name} for planner ${id} (${clip(String((error as Error)?.message ?? error), 200)}); nothing was started. Retry.`);
    });
    const text = existing?.text ?? await ctx.readStorageFile(id, "epic.md");
    if (!text?.trim()) throw new Error(`Planner ${id}'s epic.md is missing or empty.`);
    const epic = parseEpic(text);
    if ("errors" in epic) throw new Error(`Planner ${id}'s epic.md does not parse:\n${epic.errors.map((e) => `- ${e}`).join("\n")}`);
    const path = existing?.path ?? await ctx.writeArtifact(id, projectId, name, text);
    return { path, epic };
  }

  /** chief_consult planThreadId on an epic planner: the one advisor round of its epic.md, reviewed from a write-once snapshot. */
  async function startEpicConsult(params: z.infer<typeof consultParams>, plannerId: string, chiefThreadId: string, projectId: string) {
    const planner = store.get(plannerId);
    if (!planner || !isEpicPlan(planner) || !ctx.controlsThread(planner, chiefThreadId)) {
      throw new Error(`No managed epic planner ${plannerId} for this Chief.`);
    }
    if (planner.plan_review !== "requested") {
      throw new Error(planner.plan_review
        ? `Epic planner ${plannerId} already had its one advisor round (${planner.plan_review}); an epic gets one round only.`
        : `Epic planner ${plannerId} has not asked for its review: wait for its chief_report with epicReview.`);
    }
    return launchAdvisor(params, plannerId, `Epic ${plannerId} is already entering review.`, planner.branch, chiefThreadId, projectId, async () => {
      const { path } = await epicSnapshot(planner, projectId, `epic-review-r${planner.report_seq}.md`);
      return { epic: { plannerThreadId: plannerId, snapshotPath: path } };
    });
  }

  /** The one advisor launch of chief_consult, for a plan or an epic target: admission lock, advisor spawn and the review-state commit.
   * `target` builds the brief's plan or epic input inside the lock. */
  async function launchAdvisor(params: z.infer<typeof consultParams>, targetId: string, busy: string, targetBranch: string | null,
    chiefThreadId: string, projectId: string, target: () => Promise<Pick<Parameters<typeof advisorBrief>[0], "plan" | "epic">>) {
    if (planAdmissions.has(targetId)) throw new Error(busy);
    planAdmissions.add(targetId);
    try {
      const input = await target();
      const branch = params.branch ?? targetBranch ?? undefined;
      const prepared = await ctx.managedSpawn.prepare(projectId, { role: "advisor", hostId: await ctx.projectHostId(projectId) });
      const title = `Consult · ${params.title.replace(/^Consult · /, "")}`;
      const prompt = advisorBrief({ commands: ctx.host.commands, title: params.title, chiefThreadId, mission: params.mission, context: params.context, branch, ...input });
      const thread = await ctx.managedSpawn.launch(prepared,
        { projectId, environment: await readerEnvironment(projectId, branch), title, prompt },
        { role: "advisor", chiefThreadId, planThreadId: targetId, ...(branch ? { branch } : {}) });
      // Set after the launch: a failed launch leaves the request open and no gate.
      store.setPlanReview(targetId, "required");
      return { threadId: thread.id, title, projectId };
    } finally { planAdmissions.delete(targetId); }
  }

  /** chief_consult planThreadId: an optional read-only advisor review of a plan, in the project's own checkout. */
  async function startPlanConsult(params: z.infer<typeof consultParams>, plannerId: string, chiefThreadId: string, projectId: string) {
    const planner = store.get(plannerId);
    const refusal = planner && planner.role === "planner" && ctx.controlsThread(planner, chiefThreadId) ? ctx.planReview.consultRefusal(planner) : { kind: "noOpenPlan" } as const;
    if (!planner || refusal) {
      switch (refusal?.kind) {
        case "revision": throw new Error(`${plannerId} is a revision; a revision gets no review: delegate its waves.`);
        case "decided": throw new Error(`Plan ${plannerId} already had its one review (${refusal.decider?.thread_id ?? "?"}): ${ctx.planReviewRefusal(planner!) ?? ctx.nextAction(planner!) ?? "delegate its waves."}`);
        case "inReview": throw new Error(BUSY_STATUSES.has(refusal.advisor.state)
          ? `Plan ${plannerId} is already in review by ${refusal.advisor.thread_id}: wait for ${refusal.advisor.thread_id}, or chief_stop it first.`
          : `Plan ${plannerId} is in review by ${refusal.advisor.thread_id}, which ended its turn without advice: chief_continue (threadId: ${refusal.advisor.thread_id}) asking for its chief_report, or chief_stop it first.`);
        default: throw new Error(`No managed planner ${plannerId} with an open plan for this Chief.`);
      }
    }
    return launchAdvisor(params, plannerId, `Plan ${plannerId} is being submitted or already entering review: retry chief_consult once its ready alert arrives.`, planner.branch, chiefThreadId, projectId, async () => ({
      plan: {
        plannerThreadId: plannerId, paths: planWavesFor(plannerId).map((wave) => wave.path),
        summary: planner.result ? clip(planner.result, 1_500) : null, reportPath: planner.report_path,
      },
    }));
  }

  function delegate(params: z.infer<typeof delegateParams>, callerThreadId?: string | null) {
    const run = ctx.state.delegating.then(() => startWorker(params, callerThreadId));
    ctx.state.delegating = run.catch(() => undefined);
    return run;
  }

  /** Fails ruled out along a replaces: chain, newest first, from worker threadId back to the chain head. */
  function chainFails(threadId: string): FailEntry[] {
    // Stored oldest-first; `at` is the report time (absent on older rows, which sort as oldest).
    type Stored = FailEntry & { at?: number };
    const parse = (json: string | null) => (json ? JSON.parse(json) as Stored[] : []).reverse();
    const all: Stored[] = [];
    for (const id of ledger.taskChain(threadId)) {
      const worker = store.get(id);
      if (!worker) continue;
      const reviewers = (reviewerFails.all(id) as { fails: string }[]).flatMap((row) => parse(row.fails));
      all.push(...parse(worker.fails), ...reviewers);
    }
    // Newest first across workers and reviewers, before dedup and the cap, so the latest basis wins.
    all.sort((a, b) => (b.at ?? 0) - (a.at ?? 0));
    const seen = new Set<string>();
    const out: FailEntry[] = [];
    for (const entry of all) {
      const key = `${entry.scope}\u0000${entry.text}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ text: clip(entry.text, 400), scope: clip(entry.scope, 120), basis: clip(entry.basis, 200) });
      if (out.length >= MAX_CARRIED_FAILS) break;
    }
    return out;
  }

  /** The unplanned gate whose docs repair a Spec Writer replacing `prior` is: the gate decision is docsRepair and names exactly that row. Undefined for any other delegation. */
  function docsRepairGate(prior: ManagedRow | undefined, kind: string | undefined): ReviewGate | undefined {
    const gated = prior && kind === "spec-writer" ? ctx.gateOf(prior) : null;
    return gated && !gated.gate.plan_thread_id && gated.decision.kind === "docsRepair" && gated.decision.replaces.thread_id === prior!.thread_id ? gated.gate : undefined;
  }

  type FixAdmission = { run: "gate"; gate: ReviewGate } | { run: "chat"; gate?: undefined };

  /** A replaces: that is a fix run: the gate's one fix run (replaces the gate's repair target), or a chat fix
   * (replaces a completed gate target or fix run while its environment lives). Throws on a refused one; null for any other delegation. */
  function fixAdmission(prior: ManagedRow, kind: string | undefined): FixAdmission | null {
    const gate = store.gateFor(prior.thread_id);
    const escalate = (fixer: string) => `The gate already had its fix run (${fixer}): escalate to the user.`;
    if (gate && repairTarget(gate).threadId === prior.thread_id && kind !== "spec-writer") {
      const fixer = gate.fixer_thread_id ? store.get(gate.fixer_thread_id) : undefined;
      if (fixer && neverReported(fixer)) throw new Error(`Fix run ${fixer.thread_id} stopped before it reported and its environment holds its partial work: chief_delegate (replaces: ${fixer.thread_id}, kind: worker).`);
      if (gate.fixer_thread_id && prior.state !== "complete") throw new Error(escalate(gate.fixer_thread_id));
      if (!gate.fixer_thread_id && prior.state !== "complete") {
        if (kind !== "worker") throw new Error(`Review gate ${gate.gate_key}'s one fix run replaces its first target: chief_delegate (replaces: ${prior.thread_id}, kind: worker).`);
        const decision = ctx.gateOf(prior)!.decision;
        if (decision.kind !== "fix") throw new Error(`Review gate ${gate.gate_key} needs no fix run. ${ctx.gateLine(gate, decision)}`);
        return { run: "gate", gate };
      }
    }
    if (gate && gate.fixer_thread_id === prior.thread_id && neverReported(prior)) {
      if (kind !== "worker") throw new Error(`Fix run ${prior.thread_id} stopped before it reported, so the gate's fix-run slot is free: chief_delegate (replaces: ${prior.thread_id}, kind: worker).`);
      const decision = ctx.gateOf(prior)!.decision;
      if (decision.kind !== "fix") throw new Error(`Review gate ${gate.gate_key} needs no fix run. ${ctx.gateLine(gate, decision)}`);
      return { run: "gate", gate };
    }
    // The one exception to the one-fix-run rule: an unplanned gate's docs repair, a Spec Writer replacing its settled fix run.
    if (gate && gate.fixer_thread_id === prior.thread_id && docsRepairGate(prior, kind)) return null;
    if (gate && prior.state !== "complete" && gate.fixer_thread_id === prior.thread_id) throw new Error(escalate(prior.thread_id));
    if (prior.state === "complete" && (prior.fix_run || gate?.targets.some((target) => target.threadId === prior.thread_id))) {
      if (kind !== "worker") throw new Error(`A change after completion is a fix run: chief_delegate (replaces: ${prior.thread_id}, kind: worker).`);
      return { run: "chat" };
    }
    return null;
  }

  /** The fix run's brief section input: the gate's evidence for a gate fix; nothing replayed for a chat fix. */
  function fixRunBrief(fix: FixAdmission, prior: ManagedRow) {
    if (fix.run === "chat") return { run: "chat" as const, branch: prior.branch };
    const reviewer = fix.gate.reviewer_thread_id ? store.get(fix.gate.reviewer_thread_id) : undefined;
    let findings: ReportFinding[] = [];
    try { findings = reviewer?.findings ? JSON.parse(reviewer.findings) as ReportFinding[] : []; } catch { findings = []; }
    return {
      run: fix.run,
      targets: fix.gate.targets,
      reviewer: reviewer ? { threadId: reviewer.thread_id, verdict: reviewer.verdict, verdictPath: reviewer.verdict_path, findings } : null,
    };
  }

  async function startWorker(params: z.infer<typeof delegateParams>, callerThreadId?: string | null) {
    const { chief, projectId } = await ctx.owningChief(callerThreadId);
    const prior = params.replaces ? store.get(params.replaces) : undefined;
    if (params.replaces && (!prior || prior.role !== "worker" || !ctx.controlsThread(prior, chief.thread_id) || prior.project_id !== projectId)) {
      throw new Error(`No managed worker ${params.replaces} for this Chief.`);
    }
    let priorLive: HostThread | undefined;
    if (prior) {
      priorLive = await ctx.waitIdleAfterReport(prior);
      if (BUSY_STATUSES.has(priorLive.status)) ctx.busyRejection(prior, priorLive.status, "replacing it");
      if (priorLive.deletedAt !== null || priorLive.archivedAt !== null) throw new Error(`Worker ${prior.thread_id} is not replaceable.`);
      if (!priorLive.environmentId) throw new Error(`Worker ${prior.thread_id} has no reusable environment.`);
      if (params.branch && params.branch !== prior.branch) throw new Error(`replaces: ${prior.thread_id} carries branch ${prior.branch}; pass no --branch or the same one.`);
    }
    const fix = prior ? fixAdmission(prior, params.kind) : null;
    if (fix?.run === "chat") {
      // A chat fix lands on the PR, so the forge must say it is still open and unmerged; merged, closed, missing or unknown refuses.
      const url = prior!.pr_url ?? store.gateFor(prior!.thread_id)?.targets.find((target) => target.threadId === prior!.thread_id)?.prUrl;
      const pr = url ? await prMerged(url, await ctx.projectPath(projectId)) : null;
      if (!pr?.open || pr.merged) throw new Error(`A chat fix for ${prior!.thread_id} needs its pull request open and unmerged, but ${url ? `the forge reports ${url} ${pr ? (pr.merged ? "merged" : "closed") : "unknown"}` : "it has no pull request"}. Start new work with chief_delegate (no replaces:), or retry when the forge answers.`);
    }
    // An open review gate pinned its targets: fixes go through the gate's fix run.
    const gate = prior ? store.gateFor(prior.thread_id) : params.planThreadId ? store.gate(`plan:${params.planThreadId}`) : undefined;
    if (!fix && gate?.targets.some((target) => store.get(target.threadId)?.state !== "complete")) {
      if (prior && gate.targets.some((target) => target.threadId === prior.thread_id) && params.kind !== "spec-writer") {
        throw new Error(`The review gate pinned ${prior.thread_id}; fixes go through the gate's fix run on its first target ${repairTarget(gate).threadId}. ${ctx.gateLine(gate, ctx.gateOf(prior)!.decision)}`);
      }
      // One writable owner per gate: a docs repair waits for the fix run.
      const busyFixer = isWriter(params.kind) && gate.fixer_thread_id ? store.get(gate.fixer_thread_id) : undefined;
      if (busyFixer && !terminal(busyFixer.state) && !isReady(busyFixer) && !["blocked", "failed"].includes(busyFixer.state) && busyFixer.last_report_state !== "blocked") {
        throw new Error(`Review gate ${gate.gate_key}'s fix run ${busyFixer.thread_id} is still working on the branch: wait for its report, then repair the docs.`);
      }
    }
    const docsRepair = docsRepairGate(prior, params.kind);
    // A pinned target or fix run other than the replaced row gives way only when its live BB thread is idle too, not just its managed row.
    const liveBusy = new Set<string>();
    for (const id of docsRepair ? [...docsRepair.targets.map((target) => target.threadId), docsRepair.fixer_thread_id] : []) {
      if (id && id !== prior!.thread_id && BUSY_STATUSES.has((await ctx.host.threads.get(id)).status)) liveBusy.add(id);
    }
    const resolved = resolveDelegation(params, prior);
    const { issueUrl, verifyCommand } = resolved;
    // A fix run is no plan wave: a gate's fix run stays linked to the gate's plan; a chat fix is linked to none.
    const planThreadId = fix ? fix.gate?.plan_thread_id ?? undefined : resolved.planThreadId;
    const wave = fix ? undefined : resolved.wave;
    const unplannedReason = fix ? undefined : resolved.unplannedReason;
    // Every new delegation starts from a plan wave. replaces: hands off an already-gated
    // delegation, so it passes; the escape hatch must say why.
    if (planThreadId === undefined && !prior && !params.unplannedReason) {
      throw new Error("New work needs a plan: call chief_plan first, then delegate its waves with planThreadId and wave. To skip the plan, pass unplannedReason (CLI: --unplanned-reason) with your reason.");
    }
    const { kind, planPath, waveTotal, waveNext, waveIndependent, stackBase, designWave, implementsDesign, contracts, specSources, specDocs, baseline, specWave, lane, sideChain } = fix
      ? { kind: "worker" as const, waveNext: null, waveIndependent: false, designWave: false, implementsDesign: null, specSources: [], specDocs: [], baseline: false, specWave: false, lane: "implementation" as const, planPath: undefined, waveTotal: undefined, stackBase: undefined, contracts: undefined, sideChain: undefined }
      : plans.admitDelegation({
        chiefId: chief.thread_id, prior, kind: params.kind, resolvedKind: resolved.kind, planThreadId, wave, branch: params.branch, prUrl: params.prUrl,
      });
    // A first side-lane writer folds onto the chain's one branch and pull request, whatever Chief passed.
    const branch = sideChain?.branch ?? resolved.branch;
    const prUrl = sideChain ? sideChain.prUrl ?? undefined : resolved.prUrl;
    if (implementsDesign !== null) {
      // The design worker whose artboards this wave builds on: the one being replaced, else the wave's latest.
      const designer = prior && prior.plan_thread_id === planThreadId && prior.plan_wave === implementsDesign
        ? prior
        : latestWorker(planThreadId!, implementsDesign);
      if (!designer?.owner_approval) {
        throw new Error(`Wave ${implementsDesign} is design-only and wave ${wave} implements it: the owner must approve its artboards first. ${designer ? `Show the user the artboards from ${designer.thread_id}'s report, then record their decision with chief_owner_approval (workerThreadId: ${designer.thread_id}) and repeat this call.` : `No worker has delegated wave ${implementsDesign} yet.`}`);
      }
    }
    // One task branch carries one implementation-lane worker plus the plan's side-lane Spec Writer:
    // a second worktree cannot check out a branch another one already holds, and the spawn would fail with a raw git error.
    const holder = branch
      ? store.all().find((row) => row.role === "worker" && !terminal(row.state)
        && row.project_id === projectId && row.branch === branch && row.thread_id !== params.replaces
        && !(planThreadId !== undefined && coexists(row, planThreadId, wave, lane))
        // A gate fix run works on the pinned targets' branch: its targets do not hold it.
        && !(fix?.gate && fix.gate.targets.some((target) => target.threadId === row.thread_id))
        // A docs repair does not wait on a gate's fixer that is no longer busy; a busy one still holds the branch.
        && !(isWriter(kind) && gate && !BUSY_STATUSES.has(row.state) && !liveBusy.has(row.thread_id) && gate.fixer_thread_id === row.thread_id)
        // An unplanned gate's docs repair: its idle targets give way (the repair works on their branch and completes none of them).
        && !(docsRepair && !BUSY_STATUSES.has(row.state) && !liveBusy.has(row.thread_id) && docsRepair.targets.some((target) => target.threadId === row.thread_id))
        // A legacy tester or corrector that is not busy does not hold the branch on the gate's repair paths; a busy one still does, whatever it last reported.
        && !((fix?.gate || isWriter(kind)) && gate && [gate.tester_thread_id, gate.corrector_thread_id].includes(row.thread_id)
          && !BUSY_STATUSES.has(row.state)))
      : undefined;
    if (holder) {
      throw new Error(`Branch ${branch} already carries the active worker “${holder.title}” (${holder.thread_id}). Complete that worker, or give this delegation its own branch and pull request.`);
    }
    const hostId = prior ? await ctx.environmentHostId(priorLive!.environmentId!) : await ctx.projectHost(projectId);
    const prepared = await ctx.managedSpawn.prepare(projectId, { role: kind, hostId });
    // Nothing in this preparation may fail the delegation: without a path the brief simply has no wrapper.
    const heavyPath = isWriter(kind) || !hostId ? null
      : await ctx.settings.get().then((values) => ctx.publishHeavy(hostId, heavySlotCount(values)))
        .catch((error) => { bb.log.warn(`Heavy-command slots are unavailable for ${params.title}: ${String(error)}`); return null; });
    // The command guard acts only for threads marked after launch; publishing its files never fails or blocks the delegation.
    if (hostId) await ctx.publishGuard(hostId).catch((error) => bb.log.warn(`The command guard is not published for ${params.title}: ${String(error)}`));
    const planContextLine = planPath !== undefined ? `Plan file (wave ${wave} of ${waveTotal}): ${planPath}` : undefined;
    // Read before the reviewer row is re-pointed below, so a `replaces` chain always
    // hands the fresh worker the review that prompted the handoff.
    // A fix run gets the gate's evidence (or, for a chat fix, none) instead of an open review.
    const findings = prior && !fix ? ledger.openReview(prior.thread_id) : undefined;
    const ruledOut = prior ? chainFails(prior.thread_id) : [];
    let structured: ReportFinding[] | undefined;
    try { structured = findings?.findings ? JSON.parse(findings.findings) as ReportFinding[] : undefined; } catch { structured = undefined; }
    // A side-lane writer (first or same-plan repair) carries every known docs item of the waves it owns, and a blocked prior writer's blocker.
    const docsWork = isWriter(kind) && lane === "side" && planThreadId !== undefined && wave !== undefined && (!prior || prior.plan_thread_id === planThreadId) ? [
      ...schedule.ownedWorkers(planThreadId, wave).flatMap((row) => {
        const text = sectionOf(row.result ?? "", "docs needed")?.trim();
        return text && !/^none\.?$/i.test(text) ? [{ id: row.thread_id, kind: row.kind ?? "worker", wave: row.plan_wave, text }] : [];
      }),
      ...(prior?.blocker && prior.last_report_state === "blocked" ? [{ id: prior.thread_id, kind: "spec-writer", wave: prior.plan_wave, blocker: true, text: prior.blocker }] : []),
    ] : [];
    const { prompt, reviewerBrief, docsWorkFile } = workerBrief({ commands: ctx.host.commands,
      title: params.title, chiefThreadId: chief.thread_id, params, wave, waveTotal, waveNext, waveIndependent, stackBase, designWave, implementsDesign,
      contracts, planContextLine, kind, verifyCommand, branch, issueUrl, prUrl, prior, findings, structured, ruledOut, specSources, baseline,
      specDocs, specWave, lane, docsWork, heavyPath, fixRun: fix ? fixRunBrief(fix, prior!) : undefined,
      sharedReview: !!findings && ledger.targets(findings.thread_id).length > 1,
    });
    // A side-lane writer, first or repair, never reuses a worktree: its own managed worktree is cut from the chain branch, so a stale or half-rebased side checkout never reaches the fold.
    const thread = await ctx.managedSpawn.launch(prepared, {
      projectId,
      environment: prior && lane !== "side"
        ? { type: "reuse", environmentId: priorLive!.environmentId! }
        : worktreeEnvironment(hostId as string, branch),
      title: params.title, prompt,
    }, {
      role: "worker", chiefThreadId: chief.thread_id, brief: reviewerBrief,
      branch, issueUrl, prUrl, planThreadId, planWave: wave, unplannedReason, replacesThreadId: prior?.thread_id ?? null,
      kind: kind === "worker" ? null : kind, plannerOn: true, verifyCommand,
    }, fix && ((threadId) => store.batch(() => {
      if (fix.run === "gate") store.setGateActor(fix.gate.gate_key, "fixer_thread_id", threadId);
      store.setFixRun(threadId, fix.run);
    })) || undefined);
    if (hostId) await ctx.markGuarded(hostId, thread.id).catch((error) => bb.log.warn(`Could not mark ${thread.id} for the command guard: ${String(error)}`));
    // The overflow file is written after the spawn, once the thread's own storage exists; the brief names it by $BB_THREAD_STORAGE.
    if (docsWorkFile) {
      // The file is the only place the omitted source items live, so a failed write rolls the launch back: the new thread is stopped and unlinked
      // from the plan (the prior writer stays the scheduler's owner and the review gate stays closed), and Chief gets a retryable error.
      try {
        await ctx.retryWhileProvisioning(() => ctx.writeStorageFile(thread.id, DOCS_WORK_FILE, docsWorkFile));
      } catch (error) {
        const stopFailure = await ctx.host.threads.stop(thread.id).then(() => undefined, (stopError: unknown) => String(stopError));
        store.rollBackLaunch(thread.id, Date.now(), stopFailure === undefined);
        if (stopFailure !== undefined) bb.log.warn(`Could not stop ${thread.id} after its docs work list failed: ${stopFailure}`);
        throw new Error(`Could not write the docs work list for the repair writer ${thread.id} (${clip(String(error), 300)}). ${stopFailure === undefined
          ? "That thread was stopped and retired from the plan"
          : `Stopping that thread FAILED (${clip(stopFailure, 200)}): it may still be running without the work list, and it still holds the branch, so a retry is refused until you stop and archive it`}; ${prior ? `${prior.thread_id} stays the owner of the docs work` : "nothing else changed"}. Repeat this chief_delegate call${stopFailure === undefined ? "" : " after that"}.`);
      }
    }
    // A gate's first target stays live: it completes with the gate. A replaced gate fix run is superseded like any other.
    const keepsTarget = (fix?.run === "gate" ? fix.gate : docsRepair)?.targets.some((target) => target.threadId === prior?.thread_id);
    if (prior && !keepsTarget) store.completeSuperseded(prior.thread_id, Date.now());
    return { threadId: thread.id, title: params.title, projectId };
  }

  const stallCapNote = ` Stall clock not reset: ${MAX_STALL_RESETS} nudges since the last report; the hard stall alert keeps its schedule.`;

  async function continueThread(threadId: string, instruction: string, callerChiefThreadId?: string | null) {
    const row = store.get(threadId);
    if (!row || row.role === "chief") throw new Error(`No managed worker, planner, reviewer, or advisor ${threadId}.`);
    const callerChief = callerChiefThreadId ? store.get(callerChiefThreadId) : undefined;
    const effectiveChiefId = (callerChief && callerChief.role === "chief")
      ? callerChief.thread_id
      : (row.chief_thread_id ?? undefined);
    const handoff = `Hand it to a fresh worker instead: ${ctx.replacesCall(row)} ${ctx.sideLane(row) ? "starts a fresh worktree on the same branch and pull request" : "keeps the same worktree, branch, and pull request"}.`;
    if (row.role === "worker" && (row.state === "ready" || row.state === "complete")) {
      throw new Error(`Worker ${threadId} already reported ${row.state}. chief_continue never reuses a finished worker for more work — deferred acceptance criteria, a rebase or restack, or a new task. ${handoff}`);
    }
    // An unadvised advisor's gate ends when its plan is replaced or decided: resuming it would run ungated.
    if (row.role === "advisor" && ctx.planReview.advisorStale(row)) {
      throw new Error(`Advisor ${threadId} reviewed a plan revision that was since replaced or decided; it cannot be resumed. Start a fresh chief_consult (planThreadId: ${row.plan_thread_id}), or delegate the plan without it.`);
    }
    if (row.role !== "worker" && (row.state === "ready" || row.state === "complete")) {
      throw new Error(`${threadId} already reported; chief_continue is only a nudge to a thread still working. ${ctx.rerouteSteps(row)}`);
    }
    if (instruction.trim().length > MAX_NUDGE_LENGTH) {
      throw new Error(`chief_continue is a short nudge of at most ${MAX_NUDGE_LENGTH} characters to a thread that is still working. ${row.role === "worker" ? handoff : ctx.rerouteSteps(row)}`);
    }
    // Planners, reviewers, advisors, and architects all stay out of the files; only a worker
    // edits. The instruction leads so the child reads what it says first, ahead of
    // the read-only reminder. steer-if-active steers a running turn instead of
    // waiting in BB's queue, and starts a turn when the thread is idle.
    const reminder = row.role === "planner" ? planOnly() : CONTINUE_REMINDERS[row.role] ?? null;
    const text = reminder ? `${instruction}\n\n${reminder}` : instruction;
    await ctx.host.threads.send(threadId, text, { mode: "steer-if-active", senderThreadId: effectiveChiefId });
    ctx.observe.event("nudge", row, `chars=${instruction.length}`);
    const now = Date.now();
    // The store decides from the stored counter inside one synchronous transaction, not the pre-send snapshot:
    // overlapping continues and an interleaved report (which zeroes it) must each see the current value.
    const capped = store.markContinued(threadId, now, MAX_STALL_RESETS);
    return capped;
  }

  const insertPlanLog = db.prepare<[string, string, number | null, string, string, string, string, string]>(
    `INSERT INTO plan_log (plan_thread_id, author_thread_id, wave, kind, text, scope, basis, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  function appendPlanLog(row: ManagedRow, entries: z.infer<typeof logParams>["entries"] & {}) {
    const at = new Date().toISOString();
    for (const entry of entries) {
      insertPlanLog.run(row.plan_thread_id!, row.thread_id, row.plan_wave, entry.kind, entry.text, entry.scope, entry.basis, at);
    }
  }

  /** chief_log: append the caller's entries, then return unread peer entries and every wave's current owner and state. */
  function planLog(row: ManagedRow, entries: z.infer<typeof logParams>["entries"]): string {
    const planThreadId = row.plan_thread_id!;
    const unread = db.prepare(`SELECT * FROM plan_log WHERE plan_thread_id=? AND id>? AND author_thread_id<>? ORDER BY id LIMIT ?`)
      .all(planThreadId, row.log_read_id ?? 0, row.thread_id, MAX_LOG_READ + 1) as {
        id: number; author_thread_id: string; wave: number | null; kind: string; text: string; scope: string; basis: string;
      }[];
    const shown = unread.slice(0, MAX_LOG_READ);
    const write = () => {
      if (entries?.length) appendPlanLog(row, entries);
      // Only the cursor moves: never state, report_seq or the alert outbox.
      if (shown.length) store.markLogRead(row.thread_id, shown.at(-1)!.id);
    };
    // Appended entries alone touch no managed row, so only a moved cursor reloads.
    if (shown.length) store.batch(write);
    else db.transaction(write)();
    const more = unread.length > MAX_LOG_READ
      ? (db.prepare(`SELECT COUNT(*) AS n FROM plan_log WHERE plan_thread_id=? AND id>? AND author_thread_id<>?`)
        .get(planThreadId, shown.at(-1)!.id, row.thread_id) as { n: number }).n
      : 0;
    const waves = planWavesFor(planThreadId);
    return [
      entries?.length ? `Appended ${entries.length} entr${entries.length === 1 ? "y" : "ies"}.` : null,
      "## Unread peer entries",
      ...(shown.length
        ? shown.map((entry) => `- #${entry.id} ${entry.kind} wave ${entry.wave ?? "?"} @thread:${entry.author_thread_id} [${entry.scope}] ${entry.text} (basis: ${entry.basis})`)
        : ["- none"]),
      ...(more ? [`${more} more unread: call chief_log again.`] : []),
      "", "## Waves",
      ...waves.map((_, index) => {
        const line = (current: ManagedRow, label = "") => {
          const last = (current.result ?? current.status ?? "").split("\n").find((entry) => entry.trim()) ?? "";
          return `${label}@thread:${current.thread_id} ${current.state}${isSettled(current) && current.last_report_state === "ready" ? " delivered" : ""}${current.branch ? ` branch ${current.branch}` : ""}${last ? ` | ${clip(last.trim(), 160)}` : ""}`;
        };
        const current = latestWorker(planThreadId, index + 1);
        const writer = latestSideWriter(planThreadId, index + 1);
        if (!current && !writer) return `- wave ${index + 1}: not delegated`;
        return `- wave ${index + 1}: ${[current ? line(current) : "no implementation row", ...(writer ? [line(writer, "Spec Writer ")] : [])].join("; ")}`;
      }),
    ].filter((line) => line !== null).join("\n");
  }
  return { appendPlanLog, approvedDesign, helperExecution, plannerFacts, snapshot, epicSnapshot, continueThread, delegate, planLog, stallCapNote, startConsult, startPlan };
}

