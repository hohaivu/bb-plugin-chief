import { DOCS_WORK_FILE, advisorBrief, plannerBrief, resolveDelegation, workerBrief } from "../research/delegationBrief";
import { failKey, sectionOf } from "../report/reportIntake";
import { MAX_CARRIED_FAILS } from "../reportLimits";
import { isReady, isSettled, isWriter } from "../plan/waveSchedule";
import { neverReported } from "../plan/planProgress";
import { worktreeEnvironment } from "../research/managedSpawn";
import { heavySlotCount } from "../research/heavySlots";
import { repairTarget, type ReviewGate } from "../db/threadStore";
import { CONTINUE_REMINDERS, EPIC_ONLY, planAdmissions, planOnly } from "../core/roles";
import { type FailEntry, type ManagedRow, type ModelSelection, type ReportFinding, terminal } from "../types";
import { clip } from "../core/text";
import { isEpicPlan, loadEpicRules, parseEpic } from "../plan/epic";
import { prMerged } from "../forge/forge";
import { z } from "zod";
import { consultParams, delegateParams, logParams, planParams } from "../tools/shapes";
import { BUSY_STATUSES, MAX_NUDGE_LENGTH, MAX_RESULT_LENGTH } from "./constants";
import type { HostSpawnEnvironment, HostThread } from "../host/port";
import type { Ctx } from "./context";

/** chief_continue calls per stall episode that re-arm the stall clock; later ones still deliver the nudge but leave the alert schedule alone. A report resets the count. */
const MAX_STALL_RESETS = 2;

const MAX_LOG_READ = 30;

/** `title` under "<prefix> · ", not doubled when it already has it. */
const withPrefix = (prefix: "Epic" | "Plan" | "Consult", title: string) => `${prefix} · ${title.replace(new RegExp(`^${prefix} · `), "")}`;

export function createDelegation(ctx: Ctx) {
  const { bb, coexists, db, latestSideWriter, latestWorker, ledger, planWavesFor, plans, reviewerFails, schedule, store } = ctx;
  /** A read-only role's environment: a fresh worktree on `branch` when it names one, else the project default. */
  async function readerEnvironment(projectId: string, branch?: string) {
    return branch ? worktreeEnvironment(await ctx.projectHost(projectId), branch) : { type: "project-default" as const };
  }

  /** The spawn modes of one launch (a planner or a Researcher) and its research helpers, all checked against one read of Chief's mode.
   * With `research`, the helpers run on the explicit Research helper pick (cooldown-checked) when one is stored, else on the role's own `execution`.
   * Without `inheritChiefMode` (an unverified caller, e.g. the CLI) every launch keeps the project default permission mode. */
  async function launchModes(chiefThreadId: string, hostId: string | null, projectId: string, execution: Partial<ModelSelection>, research = true, inheritChiefMode = true) {
    const chiefMode = inheritChiefMode ? await ctx.chiefPermissionMode(chiefThreadId) : null;
    const permissionMode = await ctx.permissionModeFor(chiefThreadId, hostId, projectId, execution.providerId, chiefMode);
    const picked = research && hostId && ctx.readRoleModel(hostId, "research-helper") ? await ctx.spawnExecution("research-helper", hostId, projectId) : null;
    const helperExecution: Partial<ModelSelection> = picked ?? execution;
    const helperPermissionMode = helperExecution.providerId === execution.providerId ? permissionMode
      : await ctx.permissionModeFor(chiefThreadId, hostId, projectId, helperExecution.providerId, chiefMode);
    return { permissionMode, helperExecution, helperPermissionMode };
  }

  /** A plan is read-only work in the project-default environment — its own worktree in projects whose default is a worktree, else the project checkout; with a branch, a fresh worktree on it. Nothing is implemented until Chief delegates.
   * `verifiedChief`: only the chief_plan tool, which verified the caller as the active Chief, lends the planner Chief's permission mode. */
  async function startPlan(params: z.infer<typeof planParams>, callerThreadId?: string | null, verifiedChief = false) {
    const { chief, projectId } = await ctx.owningChief(callerThreadId);
    const epicRules = params.mode === "epic" ? loadEpicRules() : undefined;
    if (params.mode === "epic" && epicRules === undefined) {
      throw new Error("chief_plan did not start: epic mode needs the plugin's epic rules file epic-rules.md (dist/prompts/epic-rules.md or src/prompts/epic-rules.md), which is missing. Reinstall or rebuild the plugin.");
    }
    if (params.revises) ctx.assertNoOpenEscalation(chief.thread_id, [params.revises]);
    const revision = params.revises ? revisionInput(params.revises, chief.thread_id) : undefined;
    // A revision keeps the binding its original planner had; every refusal below runs before any freshen or spawn.
    const revised = params.revises ? store.get(params.revises) : undefined;
    let researchReportSeq: number | null = null;
    if (revised?.research_thread_id) {
      // A revision reads only the exact facts snapshot its original plan was bound to.
      revision!.factsPath = (await boundFacts(revised.research_thread_id, revised.research_report_seq, projectId)).factsPath;
      researchReportSeq = revised.research_report_seq;
    }
    // A revision stays on the branch its original planner read.
    const branch = params.branch ?? revised?.branch ?? undefined;
    const hostId = (await ctx.projectHostId(projectId)) ?? null;
    const prepared = await ctx.managedSpawn.prepare(projectId, { role: "planner", hostId });
    // A revision runs no research, so its helpers (none) keep the planner's execution.
    const { permissionMode, helperExecution, helperPermissionMode } = await launchModes(chief.thread_id, hostId, projectId, prepared.execution, !revision, verifiedChief);
    const title = withPrefix(epicRules !== undefined ? "Epic" : "Plan", params.title);
    const prompt = plannerBrief({
      title: params.title, chiefThreadId: chief.thread_id, mission: params.mission, context: params.context,
      revision, branch, ...(epicRules !== undefined ? { epic: { rules: epicRules, maxResultLength: MAX_RESULT_LENGTH } } : {}), commands: ctx.host.commands, helperExecution, helperPermissionMode,
    });
    const warning = branch ? null : await ctx.freshenChiefCheckout(chief);
    const environment = await readerEnvironment(projectId, branch);
    const thread = await ctx.managedSpawn.launch(prepared,
      { projectId, environment, title, prompt, extra: permissionMode ? { permissionMode } : {} },
      { role: "planner", chiefThreadId: chief.thread_id, replacesThreadId: params.revises ?? null, researchThreadId: revised?.research_thread_id ?? null, researchReportSeq, planMode: params.mode ?? null, ...(branch ? { branch } : {}) },
      // Earlier revision attempts that failed or stopped are superseded atomically with the new one.
      params.revises ? (newId) => {
        const now = Date.now();
        for (const earlier of ctx.planReview.revisions(params.revises!).all) {
          if (earlier.thread_id !== newId && !BUSY_STATUSES.has(earlier.state) && !terminal(earlier.state)) store.completeSuperseded(earlier.thread_id, now);
        }
      } : undefined);
    if (hostId) await ctx.guardReadOnly(hostId, thread, environment);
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

  /** A plan's bound facts snapshot of ready report `seq`, recreated once from a planner's facts.md when intake's write failed. Missing or unreadable refuses. */
  async function boundFacts(boundId: string, seq: number | null, projectId: string): Promise<{ factsPath: string }> {
    if (seq == null) throw new Error(`The plan's facts binding to ${boundId} has no ready report; nothing was started.`);
    const name = `facts-approved-r${seq}.md`;
    const facts = await snapshot(boundId, projectId, name, store.get(boundId)?.role === "planner"
      ? () => plannerFacts(boundId)
      : async () => { throw new Error(`The facts snapshot ${name} of ${boundId} is missing; nothing was started.`); });
    return { factsPath: facts.path };
  }

  /** chief_plan revises: P is allowed only once P's one review asked for changes and no revision is in or working; returns the revision brief input. */
  function revisionInput(plannerId: string, chiefThreadId: string): NonNullable<Parameters<typeof plannerBrief>[0]["revision"]> {
    const planner = store.get(plannerId);
    if (!planner || planner.role !== "planner" || !ctx.controlsThread(planner, chiefThreadId)) throw new Error(`No managed planner ${plannerId} for this Chief.`);
    const refusal = ctx.planReview.revisionRefusal(planner);
    if (refusal.kind !== "ok") {
      switch (refusal.kind) {
        case "epic": throw new Error(`${plannerId} is an epic planner: an epic is not revised. Relay the advisor's findings with chief_continue (threadId: ${plannerId}); the planner corrects epic.md.`);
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

  /** Why a second advisor may not start on `subject` (a plan or a worker) while `advisor` is its open attempt. */
  const inReview = (subject: string, doing: string, advisor: ManagedRow) => new Error(BUSY_STATUSES.has(advisor.state)
    ? `${subject} is already ${doing} by ${advisor.thread_id}: wait for ${advisor.thread_id}, or chief_stop it first.`
    : `${subject} is ${doing} by ${advisor.thread_id}, which ended its turn without advice: chief_continue (threadId: ${advisor.thread_id}) asking for its chief_report, or chief_stop it first.`);

  async function startConsult(params: z.infer<typeof consultParams>, callerThreadId?: string | null) {
    const { chief, projectId } = await ctx.owningChief(callerThreadId);
    if (params.workerThreadId) return startWorkerConsult(params, params.workerThreadId, chief.thread_id, projectId);
    const planId = params.planThreadId!;
    if (isEpicPlan(store.get(planId))) return startEpicConsult(params, planId, chief.thread_id, projectId);
    return startPlanConsult(params, planId, chief.thread_id, projectId);
  }

  /** chief_consult workerThreadId: a read-only advisor diagnosing worker W in W's own environment, so it sees W's uncommitted and unpushed state.
   * Advice only: nothing waits on it, and it never touches plan_review. */
  async function startWorkerConsult(params: z.infer<typeof consultParams>, workerId: string, chiefThreadId: string, projectId: string) {
    const worker = store.get(workerId);
    if (!worker || worker.role !== "worker" || !ctx.controlsThread(worker, chiefThreadId)) throw new Error(`No managed worker ${workerId} for this Chief.`);
    if (worker.state === "complete") throw new Error(`Worker ${workerId} is complete: it is not consultable.`);
    return launchAdvisor(params, workerId, `Worker ${workerId} is already entering a consult: retry once its ready alert arrives.`, null, chiefThreadId, projectId, async () => {
      // Under the admission lock: a consult that waited on an earlier one sees that advisor here, so one worker never has two open advisors.
      const { attempt } = ctx.planReview.advisors(workerId);
      if (attempt) throw inReview(`Worker ${workerId}`, "being diagnosed", attempt);
      const live = await ctx.host.threads.get(workerId);
      if (BUSY_STATUSES.has(live.status)) ctx.busyRejection(worker, live.status, "starting a consult");
      if (live.deletedAt !== null || live.archivedAt !== null) throw new Error(`Worker ${workerId} is not consultable.`);
      if (!live.environmentId) throw new Error(`Worker ${workerId} has no reusable environment.`);
      return {
        worker: {
          threadId: workerId, title: worker.title, branch: worker.branch, kind: worker.kind, reportPath: worker.report_path,
          reviews: ctx.taskReviews(worker),
        },
        environmentId: live.environmentId,
      };
    });
  }

  /** A write-once snapshot `<name>` of an epic planner's live epic.md, in its Chief artifact dir: an existing one is reused, never rewritten.
   * The live file must exist and parse before a new snapshot is written. Returns the snapshot path and its parsed epic. */
  async function epicSnapshot(planner: ManagedRow, projectId: string, name: string) {
    const id = planner.thread_id;
    const parse = (text: string) => {
      const epic = parseEpic(text);
      if ("errors" in epic) throw new Error(`Planner ${id}'s epic.md does not parse:\n${epic.errors.map((e) => `- ${e}`).join("\n")}`);
      return epic;
    };
    let parsed: ReturnType<typeof parse> | undefined;
    const { path, text } = await snapshot(id, projectId, name, async () => {
      const live = await ctx.readStorageFile(id, "epic.md");
      if (!live?.trim()) throw new Error(`Planner ${id}'s epic.md is missing or empty.`);
      parsed = parse(live);
      return live;
    });
    return { path, epic: parsed ?? parse(text) };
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

  /** The one advisor launch of chief_consult: admission lock, advisor spawn and, for a plan or an epic target, the review-state commit.
   * `target` builds the one typed target inside the lock: the brief's plan or epic input, or a worker (with the environment it reuses).
   * A worker target reuses that environment, is marked read-only by thread, and sets no plan review. */
  async function launchAdvisor(params: z.infer<typeof consultParams>, targetId: string, busy: string, targetBranch: string | null,
    chiefThreadId: string, projectId: string, target: () => Promise<Pick<Parameters<typeof advisorBrief>[0], "plan" | "epic"> | { worker: NonNullable<Parameters<typeof advisorBrief>[0]["worker"]>; environmentId: string }>) {
    if (planAdmissions.has(targetId)) throw new Error(busy);
    planAdmissions.add(targetId);
    try {
      const input = await target();
      const reused = "worker" in input ? input.environmentId : undefined;
      const branch = params.branch ?? targetBranch ?? undefined;
      const hostId = reused ? await ctx.environmentHostId(reused) : await ctx.projectHostId(projectId);
      const prepared = await ctx.managedSpawn.prepare(projectId, { role: "advisor", hostId });
      const title = withPrefix("Consult", params.title);
      const prompt = advisorBrief({ commands: ctx.host.commands, title: params.title, chiefThreadId, mission: params.mission, context: params.context, branch, ...("worker" in input ? { worker: input.worker } : input) });
      const environment: HostSpawnEnvironment = reused ? { type: "reuse", environmentId: reused } : await readerEnvironment(projectId, branch);
      const thread = await ctx.managedSpawn.launch(prepared, { projectId, environment, title, prompt },
        { role: "advisor", chiefThreadId, ...(reused ? { workerThreadId: targetId } : { planThreadId: targetId, ...(branch ? { branch } : {}) }) });
      if (reused) {
        if (hostId) await ctx.guardReadOnly(hostId, thread, environment);
      } else store.setPlanReview(targetId, "required"); // after the launch: a failed launch leaves the request open and no gate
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
        case "inReview": throw inReview(`Plan ${plannerId}`, "in review", refusal.advisor);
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
      const key = failKey(entry);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ text: clip(entry.text, 400), scope: clip(entry.scope, 120), basis: clip(entry.basis, 200) });
      if (out.length >= MAX_CARRIED_FAILS) break;
    }
    return out;
  }

  /** The unplanned gate whose docs repair a Spec Writer replacing `prior` is: the gate decision is docsRepair and names exactly that row. Undefined for any other delegation. */
  function docsRepairGate(prior: ManagedRow | undefined, kind: string | undefined): ReviewGate | undefined {
    const gated = prior && isWriter(kind) ? ctx.gateOf(prior) : null;
    return gated && !gated.gate.plan_thread_id && gated.decision.kind === "docsRepair" && gated.decision.replaces.thread_id === prior!.thread_id ? gated.gate : undefined;
  }

  /** A gate fix run carries what justified it: its branch's routed findings, the original verdict's reviewer, and how many branches the gate fixes. */
  type FixAdmission = { run: "gate"; gate: ReviewGate; branch: string; required: number; findings: ReportFinding[]; reviewer: ManagedRow } | { run: "chat"; gate?: undefined };

  /** A replaces: that is a fix run: a gate fix run (replaces its fix chain's target, or that chain's never-reported fix run), or a chat fix
   * (replaces a completed gate target or fix run while its environment lives). Throws on a refused one; null for any other delegation. */
  function fixAdmission(prior: ManagedRow, kind: string | undefined): FixAdmission | null {
    const gate = store.gateFor(prior.thread_id);
    const gated = gate ? ctx.gateOf(prior) : null;
    const escalate = (fixer: string) => `The gate already had its fix run (${fixer}): escalate to the user.`;
    /** The gate's fix run on `branch`: refused unless the gate's decision asks for one there. */
    const admit = (branch: string): FixAdmission => {
      const { decision } = gated!;
      const owed = decision.kind === "fix" ? decision.chains.find((chain) => chain.branch === branch) : undefined;
      if (decision.kind !== "fix" || !owed) throw new Error(`Review gate ${gate!.gate_key} needs no fix run on branch ${branch}. ${ctx.gateLine(gate!, decision)}`);
      return { run: "gate", gate: gate!, branch, required: decision.required, findings: owed.findings, reviewer: decision.reviewer };
    };
    const chain = gated?.chains.find((candidate) => candidate.threadId === prior.thread_id);
    if (gate && chain && !isWriter(kind)) {
      const fixerId = gate.fixers.get(chain.branch);
      const fixer = fixerId ? store.get(fixerId) : undefined;
      if (fixer && neverReported(fixer)) throw new Error(`Fix run ${fixer.thread_id} stopped before it reported and its environment holds its partial work: chief_delegate (replaces: ${fixer.thread_id}, kind: worker).`);
      if (fixerId && prior.state !== "complete") throw new Error(escalate(fixerId));
      if (!fixerId && prior.state !== "complete") {
        if (kind !== "worker") throw new Error(`Review gate ${gate.gate_key}'s one fix run replaces its ${chain.threadId === repairTarget(gate).threadId ? "first" : `branch ${chain.branch}'s`} target: chief_delegate (replaces: ${prior.thread_id}, kind: worker).`);
        return admit(chain.branch);
      }
    }
    const owned = gate && [...gate.fixers].find(([, id]) => id === prior.thread_id);
    if (gate && owned && neverReported(prior)) {
      if (kind !== "worker") throw new Error(`Fix run ${prior.thread_id} stopped before it reported, so the gate's fix-run slot is free: chief_delegate (replaces: ${prior.thread_id}, kind: worker).`);
      return admit(owned[0]);
    }
    // The one exception to the one-fix-run rule: an unplanned gate's docs repair, a Spec Writer replacing its settled fix run.
    if (gate && owned && docsRepairGate(prior, kind)) return null;
    if (gate && owned && prior.state !== "complete") throw new Error(escalate(prior.thread_id));
    if (prior.state === "complete" && (prior.fix_run || gate?.targets.some((target) => target.threadId === prior.thread_id))) {
      if (kind !== "worker") throw new Error(`A change after completion is a fix run: chief_delegate (replaces: ${prior.thread_id}, kind: worker).`);
      return { run: "chat" };
    }
    return null;
  }

  /** The fix run's brief section input: the gate's evidence for a gate fix, only this branch's blocking code findings; nothing replayed for a chat fix. */
  function fixRunBrief(fix: FixAdmission, prior: ManagedRow) {
    if (fix.run === "chat") return { run: "chat" as const, branch: prior.branch };
    const { reviewer } = fix;
    return {
      run: fix.run,
      branch: fix.branch,
      chainCount: fix.required,
      targets: fix.gate.targets,
      reviewer: { threadId: reviewer.thread_id, verdict: reviewer.verdict, verdictPath: reviewer.verdict_path, findings: fix.findings },
    };
  }

  async function startWorker(params: z.infer<typeof delegateParams>, callerThreadId?: string | null) {
    const { chief, projectId } = await ctx.owningChief(callerThreadId);
    const prior = params.replaces ? store.get(params.replaces) : undefined;
    if (params.replaces && (!prior || prior.role !== "worker" || !ctx.controlsThread(prior, chief.thread_id) || prior.project_id !== projectId)) {
      throw new Error(`No managed worker ${params.replaces} for this Chief.`);
    }
    // The effective plan (inherited through replaces:) and, for a fresh stacked head, its base wave's workers are held too.
    const resolved = resolveDelegation(params, prior);
    ctx.assertNoOpenEscalation(chief.thread_id, [params.planThreadId, params.replaces, resolved.planThreadId, ...(!prior && resolved.planThreadId && resolved.wave ? ctx.stackSources(resolved.planThreadId, resolved.wave) : [])]);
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
      if (prior && gate.targets.some((target) => target.threadId === prior.thread_id) && !isWriter(params.kind)) {
        const gated = ctx.gateOf(prior)!;
        const owner = gated.chains.find((chain) => chain.branch === prior.branch) ?? repairTarget(gate);
        throw new Error(`The review gate pinned ${prior.thread_id}; fixes go through the gate's fix run on its branch's fix chain target ${owner.threadId}. ${ctx.gateLine(gate, gated.decision)}`);
      }
      // One writable owner per gate: a docs repair waits for the fix run.
      const busyFixer = isWriter(params.kind) ? [...gate.fixers.values()].map((id) => store.get(id)).find((fixer) => fixer && !terminal(fixer.state) && !isReady(fixer) && !["blocked", "failed"].includes(fixer.state) && fixer.last_report_state !== "blocked") : undefined;
      if (busyFixer) {
        throw new Error(`Review gate ${gate.gate_key}'s fix run ${busyFixer.thread_id} is still working on the branch: wait for its report, then repair the docs.`);
      }
    }
    const docsRepair = docsRepairGate(prior, params.kind);
    // A pinned target or fix run other than the replaced row gives way only when its live BB thread is idle too, not just its managed row.
    const liveBusy = new Set<string>();
    for (const id of docsRepair ? [...docsRepair.targets.map((target) => target.threadId), ...docsRepair.fixers.values()] : []) {
      if (id && id !== prior!.thread_id && BUSY_STATUSES.has((await ctx.host.threads.get(id)).status)) liveBusy.add(id);
    }
    const { issueUrl, verifyCommand } = resolved;
    // A fix run is no plan wave: a gate's fix run stays linked to the gate's plan; a chat fix is linked to none.
    const planThreadId = fix ? fix.gate?.plan_thread_id ?? undefined : resolved.planThreadId;
    if (fix) ctx.assertNoOpenEscalation(chief.thread_id, [planThreadId]);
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
        && !(isWriter(kind) && gate && !BUSY_STATUSES.has(row.state) && !liveBusy.has(row.thread_id) && [...gate.fixers.values()].includes(row.thread_id))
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
      if (fix.run === "gate") store.setGateFixer(fix.gate.gate_key, fix.branch, threadId);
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
    ctx.assertNoOpenEscalation(effectiveChiefId, [threadId]);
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
    // Planners, reviewers, advisors, and researchers all stay out of the files; only a worker
    // edits. The instruction leads so the child reads what it says first, ahead of
    // the read-only reminder. steer-if-active steers a running turn instead of
    // waiting in BB's queue, and starts a turn when the thread is idle.
    const reminder = row.role === "planner" ? (isEpicPlan(row) ? EPIC_ONLY : planOnly()) : CONTINUE_REMINDERS[row.role] ?? null;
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
  return { appendPlanLog, boundFacts, launchModes, plannerFacts, snapshot, epicSnapshot, continueThread, delegate, planLog, stallCapNote, startConsult, startPlan };
}

