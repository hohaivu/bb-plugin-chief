import { randomUUID } from "node:crypto";
import { dirname } from "node:path";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { verdictPreview } from "../research/delegationBrief";
import { computeImpactSlice, gitWithin, reviewedAncestry, type ImpactSlice } from "./impactSlice";
import { worktreeEnvironment, type ManagedSpawn } from "../research/managedSpawn";
import { helperPrompt, lensSection, loadLenses, type Lens } from "./lenses";
import type { createReviewLedger } from "./reviewLedger";
import { formatModelSelection } from "../core/modelPool";
import { sectionOf } from "../report/reportIntake";
import { clip, clipMiddle, recordedLines, type RecordedCommand } from "../core/text";
import { terminal, type ModelSelection } from "../types";
import type { HostCommands, HostThread, PermissionMode } from "../host/port";
import { repairTarget, type GateTarget, type ReviewGate, type ThreadStore } from "../db/threadStore";
import { branchReviewBrief, reviewBrief, reviewContext, type BriefTarget, type PinnedHead, type ReviewBriefInput } from "./reviewBrief";
import { chainOf, isReady, isWriter, type PlanWave } from "../plan/waveSchedule";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;


/** What startReview and startBranchReview read of a managed_threads row; the server's ManagedRow satisfies it. */
interface ReviewRow {
  thread_id: string;
  role: string;
  project_id: string;
  chief_thread_id: string | null;
  title: string;
  state: string;
  kind: "designer" | "spec-writer" | null;
  brief: string | null;
  result: string | null;
  summary: string | null;
  report_path: string | null;
  verify_command: string | null;
  recommendation: string | null;
  verdict: string | null;
  verdict_path: string | null;
  branch: string | null;
  pr_url: string | null;
  plan_thread_id: string | null;
  plan_wave: number | null;
  report_seq: number;
  replaces_thread_id: string | null;
  reject_streak: number;
  reviewed_head_sha: string | null;
  created_at: number;
  last_report_state: string | null;
}

/** What a chief_review call answers: the reviewer thread and the reply text the handler forwards. */
export type ReviewStarted = { threadId: string; title: string; created: boolean; reply: string };

/** The row fields launch writes for a reviewer. */
interface ReviewInsert {
  threadId: string; role: "reviewer" | "worker"; kind?: string | null; planThreadId?: string | null; planWave?: number | null;
  replacesThreadId?: string | null; verifyCommand?: string | null; projectId: string; chiefThreadId?: string | null; workerThreadId?: string | null;
  parentThreadId?: string | null; title: string; state?: string; status?: string | null;
  branch?: string | null; prUrl?: string | null; reviewedReportSeq?: number | null; reviewedHeadSha?: string | null;
}

/** What a review attempt asks of the BB host and the plugin server. */
export interface ReviewHost<Row> {
  /** Waits for the worker's turn to end after its report, then refuses (with the shared busy wording) while it is still busy. */
  settledLive: (worker: Row) => Promise<HostThread>;
  projectPath: (projectId: string) => Promise<string | null>;
  /** The machine the project's reviewer runs on. */
  projectHost: (projectId: string) => Promise<string>;
  environmentHost: (environmentId: string) => Promise<string | null>;
  /** The checkout path of an environment when it is on the plugin server's host, else null. Never throws; bounded. */
  localPath: (environmentId: string) => Promise<string | null>;
  /** Why the project's checkout cannot be read here, or null. Never throws. */
  checkoutSkip: (projectId: string) => Promise<string | null>;
  recordedCommands: (threadId: string) => Promise<RecordedCommand[] | null>;
  writeFile: (threadId: string, relPath: string, content: string) => Promise<unknown>;
  /** Writes `name` (may name a subfolder) under Chief's data folder for `threadId` and returns the absolute path. Works before the reviewer exists.
   * `hostId` writes on that host instead of the thread's own. */
  writeArtifact: (threadId: string, projectId: string, name: string, content: string, hostId?: string) => Promise<string>;
  alertChief: (row: Row, key: string, message: string) => Promise<unknown>;
  logError: (message: string) => void;
  /** The command lines the reviewer and helper prompts name. */
  commands: HostCommands;
}

export interface ReviewStartDeps<Row extends ReviewRow> {
  db: Database;
  store: ThreadStore<Row>;
  ledger: ReturnType<typeof createReviewLedger<Row>>;
  managedSpawn: ManagedSpawn<ReviewInsert>;
  plan: {
    reviewRefusal: (worker: Row) => string | null;
    reviewTargetsFor: (worker: Row) => Row[];
    planWavesFor: (planThreadId: string | null) => PlanWave[];
    /** A planner's side-lane Spec Writer rows (optionally one wave), oldest first. Optional: older callers omit it, and no writer is side-lane. */
    specWriters?: (planThreadId: string, wave?: number) => Row[];
    /** The Spec Writers of one task: its replaces: chain's writers plus the side-lane writers of its plan chain (taskChain ids passed in). Optional: older callers omit it, and only the replaces: chain's writers count. */
    taskWriters?: (row: Row, chainIds: string[]) => Row[];
    /** A plan row's chain base (stacked or branch-based), `skipped` while unresolved, or null for the project default. Optional: older callers omit it, and every wave is unstacked. */
    planBaseOf?: (row: Row) => { base: string } | { skipped: string } | null;
    /** The newest gate on a thread's replaces: chain, and whether it is an unplanned gate with a target still incomplete (a planned gate is never open here). Optional: older callers omit it, and the gate key is the chain root's. */
    chainGate?: (threadId: string) => { gate: ReviewGate; open: boolean } | undefined;
    /** The gate's one next-call line. Optional: older callers omit it, and a reviewer that is not busy gets the "already runs" reply. */
    nextLine?: (gate: ReviewGate) => string;
    /** Whether the original verdict still needs a fix run that no live row holds. Optional: older callers omit it, and only the registered fix runs count. */
    fixMissing?: (gate: ReviewGate) => boolean;
    /** Whether the reviewer's live BB turn is still running. Optional: older callers omit it, and the reviewer counts as busy. */
    reviewerBusy?: (reviewerThreadId: string) => Promise<boolean>;
  };
  controlsThread: (row: Row, callerChiefId: string) => boolean;
  host: ReviewHost<Row>;
  /** Chief's thread permission mode when the reviewer's provider declares it, else null. Optional: older callers omit it, and reviewers get no mode. */
  permissionModeFor?: (chiefThreadId: string, hostId: string | null, projectId: string, providerId: string | undefined, chiefMode?: PermissionMode | null) => Promise<PermissionMode | null>;
  /** Snapshot of Chief's permission mode once per launch so reviewer and helpers share the same read. */
  chiefPermissionMode?: (chiefThreadId: string) => Promise<PermissionMode | null>;
  /** Draws independent model selections from the reviewer pool for each offered lens helper. */
  drawHelperModels?: (hostId: string | null, projectId: string, count: number) => Promise<Array<Partial<ModelSelection>>>;
  /** Gives back the pool slots of a reviewer launch that threw after its draw. */
  refundPoolModels?: (picks: readonly Partial<ModelSelection>[]) => void;
  /** Records the reviewer (and optional helper) model selections in the event ledger inside the spawn transaction. */
  recordReviewModel?: (row: { thread_id: string; project_id: string; role: string }, detail: string) => void;
  /** Read-only; the production adapter never rejects (it returns null on every CLI failure). */
  forge: { head: (pullRequest: string, cwd: string | null) => Promise<PinnedHead | null> };
  /** The environment git and the forge CLIs run with; not a git transport. */
  git: { env: () => NodeJS.ProcessEnv };
}

/** One target a review covers, frozen for the attempt: its row as captured before any await and the forge head read for it. */
interface CoveredTarget<Row> { row: Row; head: PinnedHead | null }

/** The Review attempt module: one reviewer launch over frozen Reports and heads, with its scope, context, brief and ledger identity.
 * It owns the owner and duplicate checks, the in-flight dedupe, the pinned heads, the re-review scope, the impact slices
 * (one 30-entry budget across the targets), the brief, the launch with its ledger identity, the review-context.md write
 * (retries, then a Chief alert) and retiring the reviews it supersedes, and it answers with the reply text.
 *
 * Impact slices and ancestry are optional enrichment: they never throw and never refuse a review, but the launch waits for them
 * (sequential, at most 30 s per slice and 20 s per ancestry check, host lookup included). Required local results
 * (the Report, the Chief alert) never pass through this module.
 *
 * `caller` is the active Chief's row; the handler has already checked it. */
export function createReviewStart<Row extends ReviewRow>(deps: ReviewStartDeps<Row>) {
  const { db, store, ledger, managedSpawn, plan, controlsThread, host, forge } = deps;
  const existingBranchReview = db.prepare<[string, string, string]>(
    `SELECT * FROM managed_threads WHERE role='reviewer' AND worker_thread_id IS NULL AND chief_thread_id=? AND project_id=? AND branch=? AND state NOT IN ('complete','archived','deleted') ORDER BY created_at DESC, rowid DESC LIMIT 1`,
  );
  const reviewStarts = new Map<string, Promise<ReviewStarted>>();

  /** Runs one start under its key: a second call with the same key joins the first, and the entry goes once it settles. */
  async function dedupe(key: string, run: () => Promise<ReviewStarted>): Promise<ReviewStarted> {
    const inFlight = reviewStarts.get(key);
    if (inFlight) return inFlight;
    const start = run();
    reviewStarts.set(key, start);
    try {
      return await start;
    } finally {
      reviewStarts.delete(key);
    }
  }

  /** The impact slice of the commit under review, read from the project checkout with git only (no worktree is created). */
  async function impactSlice(row: Row, head: PinnedHead | null, projectDir: string | null, maxEntries: number): Promise<ImpactSlice> {
    // One 30 s deadline covers the host lookup, the branch resolution and the slice itself.
    const deadline = Date.now() + 30_000;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // A finished slice is final: neither the deadline nor a later failure may replace it with a skip.
    let completed: ImpactSlice | undefined;
    let publish: (slice: ImpactSlice) => void = () => undefined;
    const ready = new Promise<ImpactSlice>((resolve) => { publish = (slice) => { completed = slice; resolve(slice); }; });
    const expired = new Promise<ImpactSlice>((resolve) => { timer = setTimeout(() => resolve(completed ?? { skipped: "deadline (30 s) passed" }), 30_000); });
    const work = async (): Promise<ImpactSlice> => {
      if (!projectDir) return { skipped: "no local checkout of the project on the plugin server" };
      const hostSkip = await host.checkoutSkip(row.project_id);
      if (hostSkip) return { skipped: hostSkip };
      const options = () => ({ cwd: projectDir, env: deps.git.env(), maxEntries, deadlineMs: deadline - Date.now(), onReady: publish });
      if (head) return await computeImpactSlice({ ...options(), sha: head.sha, baseRef: `origin/${head.base}`, fetchRef: head.branch });
      if (!row.branch) return { skipped: "the worker has no branch and no pinned head" };
      const run = gitWithin(projectDir, deps.git.env(), deadline);
      const git = (args: string[]) => run(args).then((out) => out.trim() || null, (error: Error) => { if (error.message === "deadline") throw error; return null; });
      const sha = await git(["rev-parse", "--verify", "--quiet", `refs/heads/${row.branch}^{commit}`])
        ?? await git(["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${row.branch}^{commit}`]);
      if (!sha) return { skipped: `branch ${row.branch} not found locally` };
      // A stacked or branch-based plan wave is reviewed against its plan base, never origin/HEAD.
      const pb = deps.plan.planBaseOf?.(row);
      if (pb && "skipped" in pb) return pb;
      const baseRef = pb ? `origin/${pb.base}` : await git(["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]);
      if (!baseRef) return { skipped: "origin/HEAD not set" };
      return await computeImpactSlice({ ...options(), sha, baseRef, fetchRef: row.branch });
    };
    try {
      return await Promise.race([work(), ready, expired]);
    } catch (error) {
      return completed ?? { skipped: clip(String(error), 200) };
    } finally {
      clearTimeout(timer);
    }
  }

  /** Writes a file for a reviewer: 3 attempts (1s, 2s backoff), then alerts Chief with the consequence. Never throws; the write's result when it landed, else null.
   * `write` defaults to the reviewer's own storage; `subject` names whom the file is for in the alert. */
  async function writeStorage<T = unknown>(
    threadId: string, relPath: string, content: string, workerThreadId: string, consequence: string,
    write: (relPath: string, content: string) => Promise<T> = (path, body) => host.writeFile(threadId, path, body) as Promise<T>,
    subject = `reviewer ${threadId}`,
  ): Promise<T | null> {
    let error: unknown;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt) await new Promise((resolve) => setTimeout(resolve, attempt * 1_000));
      try {
        return await write(relPath, `${content}\n`);
      } catch (caught) { error = caught; }
    }
    // The worker's row names the same Chief, for when the reviewer's own row cannot be read.
    const row = [store.get(threadId), store.get(workerThreadId)].find((candidate) => candidate?.chief_thread_id);
    const message = `Could not write ${relPath} for ${subject} after 3 attempts: ${String(error)}. ${consequence}`;
    // The alert is the last resort; its own failure is logged rather than thrown after the reviewer has launched.
    if (row) await Promise.resolve().then(() => host.alertChief(row, `${relPath.replace(/\.[^.]+$/, "")}:${threadId}`, message)).catch((alertError) => host.logError(`${message} The Chief alert also failed: ${String(alertError)}`));
    else host.logError(message);
    return null;
  }

  const startedReply = (created: boolean, title: string, threadId: string) => `${created ? "Started" : "Using existing"} “${title}” in thread ${threadId}.`;

  /** Opens, or resumes, the review gate of W's plan (or unplanned task): pins every target's head once, then starts
   * one reviewer in a fresh worktree. Only a missing, failed or blocked reviewer is launched again;
   * with a live reviewer the call starts nothing and names it. */
  async function startReview(caller: Row, workerThreadId: string, focus?: string, acceptedGaps?: string): Promise<ReviewStarted> {
    const worker = store.get(workerThreadId);
    if (!worker || worker.role !== "worker") throw new Error(`No managed worker ${workerThreadId}.`);
    const refusal = plan.reviewRefusal(worker);
    if (refusal) throw new Error(refusal);
    const targets = plan.reviewTargetsFor(worker);
    for (const target of targets) {
      if (!controlsThread(target, caller.thread_id) || target.project_id !== caller.project_id) throw new Error(`No managed worker ${target.thread_id} for this Chief.`);
    }
    // An unplanned worker joins its chain's open unplanned gate; after a closed or planned ancestor gate its work opens `task:<worker>`.
    // A closed gate is never reused: a worker that already owns one is complete and gets no second review.
    const chained = worker.plan_thread_id ? undefined : plan.chainGate?.(workerThreadId);
    if (chained && !chained.open && chained.gate.gate_key === store.gateFor(workerThreadId)?.gate_key) {
      throw new Error(`Worker ${workerThreadId} already finished review gate ${chained.gate.gate_key}; a completed worker is not reviewed again. Hand new work to a fresh worker: chief_delegate (replaces: ${workerThreadId}, kind: worker), then chief_review it when it is ready.`);
    }
    const gateKey = worker.plan_thread_id ? `plan:${worker.plan_thread_id}`
      : chained ? (chained.open ? chained.gate.gate_key : `task:${workerThreadId}`)
      : `task:${ledger.taskChain(workerThreadId).at(-1) ?? workerThreadId}`;
    return dedupe(gateKey, async () => {
      const down = (id: string | null) => { const actor = id ? store.get(id) : undefined; return !actor || ["failed", "blocked", "archived", "deleted"].includes(actor.state); };
      let gate = store.gate(gateKey);
      const existing = !!gate;
      // After the fix run, the reviewer side is advisory: one re-review when the review asked for changes, every fix run of the gate is ready,
      // no fix run the original verdict requires is still missing, and only one reviewer has a verdict since the gate opened. A failed no-verdict advisory attempt uses no budget and is retried with the prior verdict.
      const ids = gate ? gate.targets.map((target) => target.threadId) : [];
      const settled = gate ? store.get(ledger.newestVerdictReviewer(ids) ?? "") : undefined;
      const fixers = gate ? [...gate.fixers.values()].map((id) => store.get(id)) : [];
      const afterFix = fixers.length > 0;
      const advisoryRunning = afterFix && !down(gate!.reviewer_thread_id) && gate!.reviewer_thread_id !== settled?.thread_id;
      const rereview = afterFix && !advisoryRunning && (gate!.reviewer_thread_id === settled?.thread_id || down(gate!.reviewer_thread_id))
        && settled?.verdict === "request_changes" && fixers.every((fixer) => !!fixer && (isReady(fixer) || fixer.state === "complete")) && !plan.fixMissing?.(gate!)
        && ledger.reviewersWithVerdict(ids, gate!.created_at) === 1;
      const startReviewer = !gate || (afterFix ? rereview : down(gate.reviewer_thread_id));
      if (gate && !startReviewer) {
        const running = !plan.nextLine || !plan.reviewerBusy || await plan.reviewerBusy(gate.reviewer_thread_id!);
        return {
          threadId: gate.reviewer_thread_id!, title: store.get(gate.reviewer_thread_id!)!.title, created: false,
          reply: running ? `The review gate ${gateKey} already runs reviewer ${gate.reviewer_thread_id}; nothing started.` : plan.nextLine!(gate),
        };
      }
      const projectDir = await host.projectPath(worker.project_id);
      if (!gate) {
        const pinned: GateTarget[] = [];
        for (const target of targets) {
          const live = await host.settledLive(target);
          if (live.deletedAt !== null || live.archivedAt !== null) throw new Error(`Worker ${target.thread_id} is not reviewable.`);
          if (!target.branch) throw new Error(`Worker ${target.thread_id} has no branch, so the review gate cannot pin it. Run chief_forge_init, or chief_continue (threadId: ${target.thread_id}) to push a branch.`);
          const head = await pinHead(target, projectDir);
          // The builder's own checkout must be committed and pushed: the pin holds its HEAD (a Spec Writer fold may be ahead).
          const builderDir = live.environmentId ? await host.localPath(live.environmentId) : null;
          if (!builderDir) throw new Error(`Worker ${target.thread_id}'s checkout is not on the plugin server, so its clean tree and pushed HEAD cannot be proved and the gate cannot pin it. A commit and push on that host cannot satisfy this. Hand the work to a worker whose checkout is on this host (chief_delegate (replaces: ${target.thread_id}, kind: worker)), wait for its ready report, then call chief_review again.`);
          await builderCheck(target, builderDir, head.sha, head.branch);
          pinned.push({ threadId: target.thread_id, reportSeq: target.report_seq, branch: head.branch, prUrl: target.pr_url, headSha: head.sha, base: head.base });
        }
        store.batch(() => store.openGate({ gateKey, projectId: worker.project_id, chiefThreadId: caller.thread_id, planThreadId: worker.plan_thread_id, targets: pinned, now: Date.now() }));
        gate = store.gate(gateKey)!;
      }
      if (existing) {
        // Every side launch on an existing gate works on each target's current head; the report number stays as pinned.
        const repinned: GateTarget[] = [];
        for (const target of gate.targets) repinned.push({ ...target, headSha: (await pinHead(store.get(target.threadId)!, projectDir)).sha });
        store.batch(() => store.repinGate(gateKey, repinned));
        gate = store.gate(gateKey)!;
      }
      const previous = rereview && settled ? { threadId: settled.thread_id, preview: verdictPreview(settled, host.commands), recommendation: settled.recommendation } : null;
      // The reviewer persists on success, so a retry after a failed launch starts it again.
      // Only the gate's first reviewer launch gets lens helpers; a launch that threw before setGateActor leaves this null.
      const firstReviewer = !gate.reviewer_thread_id;
      const reviewer = await launchReviewer(gate, worker, focus, acceptedGaps, projectDir, previous, firstReviewer).catch((error: unknown) => {
        throw new Error(`Review gate ${gateKey} could not start its reviewer: ${String(error)}. Call chief_review again to retry.`);
      });
      const modelNote = reviewer.execution.providerId && reviewer.execution.model ? ` Model: ${formatModelSelection(reviewer.execution)}.` : "";
      return {
        threadId: reviewer.id, title: reviewer.title, created: true,
        reply: `Review gate ${gateKey} pinned ${gate.targets.map((target) => `${target.threadId} at ${target.headSha.slice(0, 12)}`).join(", ")}. Started reviewer ${reviewer.id}.${modelNote}`,
      };
    });
  }

  /** The head a gate pins for a target: the forge's pull request head, else the remote branch tip. */
  async function pinHead(target: Row, projectDir: string | null): Promise<PinnedHead> {
    const head = target.pr_url ? await forge.head(target.pr_url, projectDir) : null;
    if (head) return head;
    if (!projectDir) throw new Error(`Cannot pin ${target.thread_id}: no pull request head and no local checkout of the project to read origin/${target.branch}.`);
    const git = gitWithin(projectDir, deps.git.env(), Date.now() + 20_000);
    const sha = (await git(["ls-remote", "origin", `refs/heads/${target.branch}`]).catch(() => "")).split(/\s/)[0];
    if (!sha) throw new Error(`Cannot pin ${target.thread_id}: branch ${target.branch} is not on origin. chief_continue (threadId: ${target.thread_id}) to push it, or run chief_forge_init.`);
    const pb = plan.planBaseOf?.(target);
    if (pb && "skipped" in pb) throw new Error(`Cannot pin ${target.thread_id}: its plan base is unresolved (${pb.skipped}).`);
    const base = pb?.base ?? (await git(["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]).catch(() => "")).trim().replace(/^origin\//, "");
    if (!base) throw new Error(`Cannot pin ${target.thread_id}: origin/HEAD is not set.`);
    return { branch: target.branch!, sha: sha.toLowerCase(), base };
  }

  /** Refuses when the builder's checkout has uncommitted changes or a HEAD the pinned commit does not contain. */
  async function builderCheck(target: Row, dir: string, pinnedSha: string, branch: string) {
    const git = gitWithin(dir, deps.git.env(), Date.now() + 20_000);
    const recovery = `chief_continue (threadId: ${target.thread_id}) to commit and push its work, or run chief_forge_init`;
    const dirty = await git(["status", "--porcelain"]).catch((error: Error) => `(${error.message})`);
    if (dirty.trim()) throw new Error(`Worker ${target.thread_id} has uncommitted changes in its checkout, so the gate cannot pin it: ${recovery}.`);
    // A builder behind the pin (a Spec Writer fold reached origin first) may lack the pinned object: fetch it before the ancestry check.
    const has = () => git(["cat-file", "-e", `${pinnedSha}^{commit}`]).then(() => true, () => false);
    if (!(await has())) await git(["fetch", "origin", `refs/heads/${branch}`]).catch(() => "");
    const contained = await git(["merge-base", "--is-ancestor", "HEAD", pinnedSha]).then(() => true, () => false);
    if (!contained) throw new Error(`Worker ${target.thread_id}'s HEAD is not in the pinned commit ${pinnedSha.slice(0, 12)} on origin: ${recovery}.`);
  }

  /** Starts the gate's reviewer in a fresh worktree on the repair target's branch, over the pinned heads. Returns its id and title. */
  async function launchReviewer(gate: ReviewGate, worker: Row, focus: string | undefined, acceptedGaps: string | undefined, projectDir: string | null, previous: ReviewBriefInput["previous"], firstReviewer: boolean) {
    const targets = gate.targets.map((target) => store.get(target.threadId)!);
    const covered: CoveredTarget<Row>[] = gate.targets.map((target) => ({ row: store.get(target.threadId)!, head: { branch: target.branch, sha: target.headSha, base: target.base } }));
    const mine = covered.find((target) => target.row.thread_id === worker.thread_id) ?? covered.find((target) => target.row.thread_id === repairTarget(gate).threadId)!;
    const workerThreadId = mine.row.thread_id;
    const planReview = targets.length > 1 || (!!worker.plan_thread_id && worker.plan_wave != null && plan.planWavesFor(worker.plan_thread_id).length > 0);
    // Sequential, each bounded by its own deadline.
    const impactSlices: NonNullable<ReviewBriefInput["impactSlices"]> = [];
    let sliceBudget = 30; // total across targets; a target past it gets 0 entries and states them as omitted
    for (const target of covered) {
      const slice = await impactSlice(target.row, target.head, projectDir, Math.min(sliceBudget, Math.max(5, Math.floor(30 / targets.length))))
        .catch((error): { skipped: string } => ({ skipped: clip(String(error), 200) }));
      impactSlices.push({ threadId: target.row.thread_id, branch: target.head?.branch ?? target.row.branch, ...slice });
      if (!("skipped" in slice)) sliceBudget -= slice.entries;
    }
    const hostId = await host.projectHost(worker.project_id);
    const prepared = await managedSpawn.prepare(worker.project_id, { role: "reviewer", hostId });
    let helperExecutions: Array<Partial<ModelSelection>> = [];
    try {
      const title = `Review · ${worker.title}`;
      const waves = plan.planWavesFor(worker.plan_thread_id);
      // A plan review sees every wave; a single worker's reviewer sees only its chain's waves.
      const chain = worker.plan_wave != null && waves.length && !planReview ? chainOf(waves, worker.plan_wave) : waves.map((_, index) => index + 1);
      const waveLines = (field: "contracts" | "criteria", max: number) => waves.length === 1
        ? waves[0]![field] ? [clip(waves[0]![field]!, max)] : []
        : chain.filter((n) => !waves[n - 1]!.absent).flatMap((n) => waves[n - 1]![field] ? [`Wave ${n} of ${waves.length}:`, clip(waves[n - 1]![field]!, max)] : []);
      const contractLines = waveLines("contracts", 3_000);
      const criteriaLines = waveLines("criteria", 2_000);
      const criteriaMissing = chain.filter((n) => !waves[n - 1]!.absent && !waves[n - 1]!.design && !waves[n - 1]!.criteria);
      const recorded = targets.length > 1 ? null : await host.recordedCommands(workerThreadId);
      const specWaves = chain.filter((n) => !!waves[n - 1]!.spec && !waves[n - 1]!.design && !waves[n - 1]!.specsSkipped);
      const specBaseline = specWaves.some((n) => !!waves[n - 1]!.baseline);
      const specUnplanned = !waves.length && ledger.taskChain(worker.thread_id).some((id) => isWriter(store.get(id)?.kind));
      const specChain = specWaves.length > 0 || specUnplanned;
      // Side-lane Spec Writers of the reviewed spec waves, any state: their fold ranges are exempt from the docs/ scope rule.
      const sideRows = (worker.plan_thread_id ? plan.specWriters?.(worker.plan_thread_id) ?? [] : []).filter((row) => specWaves.includes(row.plan_wave!));
      const sideIds = new Set(sideRows.map((row) => row.thread_id));
      const laneOf = (row: Row): "side" | "implementation" => sideIds.has(row.thread_id) ? "side" : "implementation";
      // Each target's earlier reported workers on its branch.
      const earlier = new Map<string, NonNullable<BriefTarget["earlier"]>>();
      for (const target of new Set([worker, ...targets])) {
        // A side-lane writer is a target of its own: an implementation row's earlier list never holds one.
        const reported = ledger.taskChain(target.thread_id).slice(1).flatMap((id) => { const row = store.get(id); return row?.result && (laneOf(target) === "side" || laneOf(row) !== "side") ? [row] : []; });
        // Every review keeps every Spec Writer report (a legacy writer's range has no trailer). The 4-row cap applies to the others.
        const keep = (row: Row) => isWriter(row.kind);
        const others = new Set(reported.filter((row) => !keep(row)).slice(0, 4));
        const rows = reported.filter((row) => keep(row) || others.has(row));
        earlier.set(target.thread_id, await Promise.all(rows.map(async (row) => ({
          threadId: row.thread_id, kind: row.kind, reportPath: row.report_path, lane: laneOf(row),
          ...(targets.length > 1 ? {} : { recorded: recordedLines(await host.recordedCommands(row.thread_id)) }),
        }))));
      }
      const writerRows = new Map<string, Row>();
      for (const target of new Set([worker, ...targets])) {
        const chainIds = ledger.taskChain(target.thread_id);
        const found = plan.taskWriters?.(target, chainIds) ?? chainIds.flatMap((id) => store.get(id) ?? []).filter((row) => isWriter(row.kind));
        for (const row of found) writerRows.set(row.thread_id, row);
      }
      const briefTarget = ({ row, head: pinned }: CoveredTarget<Row>): BriefTarget => ({
        threadId: row.thread_id, title: row.title, prUrl: row.pr_url, branch: row.branch, reportSeq: row.report_seq,
        hasResult: !!row.result, reportPath: row.report_path, head: pinned,
        ...(pinned ? {} : { planBase: deps.plan.planBaseOf?.(row) ?? null }),
        kind: row.kind, lane: laneOf(row), earlier: earlier.get(row.thread_id) ?? [],
        excerpts: ["Deviations from plan", "Automated Verification"].flatMap((name) => { const text = row.result ? sectionOf(row.result, name)?.trim() : undefined; return text ? [`### ${name} (excerpt)`, clip(text, 1_500)] : []; }),
      });
      // Rule blocks. An implementation wave is neither design nor absent (a legacy test wave); a legacy wave has no `feature` key and keeps the native-design and reshape rules.
      const implementation = chain.filter((n) => !waves[n - 1]!.absent && !waves[n - 1]!.design);
      const feature = !waves.length || implementation.some((n) => waves[n - 1]!.feature !== false);
      const reshape = waves.length > 0 && (chain.some((n) => waves[n - 1]!.reshape === true) || implementation.some((n) => waves[n - 1]!.feature === undefined));
      // Git listings of each covered target's slice; a skipped or missing slice, or a failed lookup, is unknown and keeps the rule.
      const sliceOf = (target: CoveredTarget<Row>) => impactSlices.find((slice) => slice.threadId === target.row.thread_id);
      const changedPaths = covered.flatMap((target) => sliceOf(target)?.changed ?? []);
      const pathsUnknown = covered.some((target) => !sliceOf(target)?.changed);
      const historyUnknown = covered.some((target) => sliceOf(target)?.docsHistory == null);
      const docs = historyUnknown || covered.some((target) => sliceOf(target)?.docsHistory === true) || changedPaths.some((path) => path.startsWith("docs/"))
        || specChain || writerRows.size > 0 || sideRows.length > 0;
      const briefInput: ReviewBriefInput = {
        commands: host.commands,
        worker: {
          ...briefTarget(mine), kind: worker.kind,
          brief: worker.brief ? clipMiddle(worker.brief, 4_000) : null,
          reported: worker.summary ?? clip(worker.result ?? "", 300),
        },
        targets: covered.map(briefTarget),
        wavePaths: waves.map((wave) => wave.path),
        chain,
        contractLines,
        criteriaLines,
        criteriaMissing,
        specWaiverLines: chain.filter((n) => waves[n - 1]!.specsSkipped)
          .map((n) => `Wave ${n} of ${waves.length}: ${waves[n - 1]!.path}: specs skipped by Chief: ${clip(waves[n - 1]!.specsSkipped!, 500)}`),
        specWaves,
        sideWriters: sideRows.map((row) => ({ threadId: row.thread_id, wave: row.plan_wave!, reportPath: row.report_path })),
        writers: [...writerRows.values()].map((row) => ({ threadId: row.thread_id, reportPath: row.report_path })),
        specUnplanned,
        specBaseline,
        recordedLines: recordedLines(recorded),
        previous,
        focus,
        acceptedGaps,
        chiefThreadId: worker.chief_thread_id,
        impactSlices,
        feature, reshape, docs,
      };
      // Files for the reviewer go under Chief's data folder on its host, in a folder unique to this attempt, before the spawn: their absolute
      // path is rendered literally into the prompt, and the reviewer's own storage is not known until it exists.
      const folder = `review-${mine.row.report_seq}/${randomUUID().slice(0, 8)}`;
      const subject = `the review of ${workerThreadId}`;
      const toArtifact = (relPath: string, body: string) => host.writeArtifact(workerThreadId, worker.project_id, relPath, body, hostId ?? undefined);
      // review-context.md lands before the launch, so a launched reviewer's prompt never names a file that was not written.
      const context = reviewContext(briefInput);
      const contextPath = context
        ? await writeStorage(workerThreadId, `${folder}/review-context.md`, context, workerThreadId, "The context is inlined into the reviewer prompt instead.", toArtifact, subject)
        : null;
      const { prompt, targets: helperTargets, helperContext, helperSlice } = reviewBrief({ ...briefInput, contextPath });
      const lenses = firstReviewer ? loadLenses() : [];
      // First reviewer launch of the gate only: one helper prompt file per loaded lens, before the launch; a lens whose write fails is not offered.
      // Each file names the set it was written against, so after any failure the survivors are rewritten against the reduced set
      // until one pass writes every lens it names (the set shrinks each round, so this ends); one pass on the healthy path.
      let offered: Lens[] = lenses;
      let written: (Lens & { path: string })[] = [];
      for (;;) {
        written = [];
        for (const lens of offered) {
          const path = await writeStorage(workerThreadId, `${folder}/review-helper-${lens.id}.md`, helperPrompt({ targets: helperTargets, context: helperContext, slice: helperSlice, lens, offered }), workerThreadId, "The reviewer reviews this lens itself.", toArtifact, subject);
          if (path) written.push({ ...lens, path });
        }
        if (written.length === 0 || written.length === offered.length) break;
        offered = written;
      }
      const reviewModelDetail = (reviewerExec: Partial<ModelSelection>, lenses: Lens[], helpers: Array<Partial<ModelSelection>>) => {
        const reviewer = formatModelSelection(reviewerExec);
        if (!lenses.length) return JSON.stringify({ reviewer });
        const full = JSON.stringify({
          reviewer,
          helpers: Object.fromEntries(lenses.map((lens, index) => [lens.id, formatModelSelection(helpers[index] ?? {})])),
        });
        if (full.length <= 300) return full;
        const compact = JSON.stringify({
          reviewer,
          helpers: Object.fromEntries(lenses.map((lens, index) => {
            const exec = helpers[index] ?? {};
            return [lens.id, exec.providerId && exec.model ? `${exec.providerId}/${exec.model}` : "default"];
          })),
        });
        return compact.length <= 300 ? compact : JSON.stringify({ reviewer });
      };
      helperExecutions = written.length === 0
        ? []
        : deps.drawHelperModels
          ? await deps.drawHelperModels(hostId, worker.project_id, written.length)
          : written.map(() => prepared.execution);
      const chiefMode = worker.chief_thread_id && deps.chiefPermissionMode
        ? await deps.chiefPermissionMode(worker.chief_thread_id)
        : undefined;
      const modeCache = new Map<string, PermissionMode | null>();
      const modeFor = async (providerId: string | undefined): Promise<PermissionMode | null> => {
        if (!worker.chief_thread_id || !deps.permissionModeFor) return null;
        const key = providerId ?? "";
        if (modeCache.has(key)) return modeCache.get(key)!;
        const mode = (await deps.permissionModeFor(worker.chief_thread_id, hostId, worker.project_id, providerId, chiefMode)) ?? null;
        modeCache.set(key, mode);
        return mode;
      };
      const permissionMode = await modeFor(prepared.execution.providerId);
      const helperModes: Array<PermissionMode | null> = [];
      for (const exec of helperExecutions) helperModes.push(await modeFor(exec.providerId));
      const thread = await managedSpawn.launch(prepared, {
        projectId: worker.project_id,
        environment: worktreeEnvironment(hostId, repairTarget(gate).branch),
        title,
        prompt: written.length
          ? [
              prompt,
              ...lensSection(
                written,
                dirname(written[0]!.path),
                (_lens, index) => ({ execution: helperExecutions[index]!, permissionMode: helperModes[index] ?? null }),
                host.commands,
              ),
            ].join("\n")
          : prompt,
        extra: permissionMode ? { permissionMode } : {},
      }, { role: "reviewer", chiefThreadId: worker.chief_thread_id, workerThreadId, reviewedReportSeq: mine.row.report_seq, reviewedHeadSha: mine.head!.sha },
      (threadId) => {
        ledger.addTargets(threadId, gate.targets.map((target) => ({
          threadId: target.threadId, reportSeq: target.reportSeq, headSha: target.headSha, prUrl: target.prUrl, branch: target.branch,
        })));
        store.batch(() => store.setGateActor(gate.gate_key, "reviewer_thread_id", threadId));
        deps.recordReviewModel?.(
          { thread_id: threadId, project_id: worker.project_id, role: "reviewer" },
          reviewModelDetail(prepared.execution, written, helperExecutions),
        );
      });
      return { id: thread.id, title, execution: prepared.execution };
    } catch (error) {
      deps.refundPoolModels?.([prepared.execution, ...helperExecutions]);
      throw error;
    }
  }

  /** The chief_review counterpart to startReview for a pull request or branch no
   * managed worker owns: same reviewer contract, but spawned on a fresh managed
   * worktree (delegate()'s exact shape) instead of the worker's reused environment.
   * A pull request resolves to its head branch through forge.head; any failure treats the raw reference as the branch. */
  async function startBranchReview(caller: Row, target: { branch?: string; pullRequest?: string }, focus?: string, acceptedGaps?: string): Promise<ReviewStarted> {
    const { thread_id: chiefThreadId, project_id: projectId } = caller;
    const pullRequestRef = target.pullRequest ?? null;
    const branch = target.branch
      ?? (await forge.head(target.pullRequest!, await host.projectPath(projectId)))?.branch
      ?? target.pullRequest!;
    // A branch a managed worker still carries is reviewed through that worker, so the review follows its plan and head.
    const owner = store.all().find((row) => row.role === "worker" && !terminal(row.state)
      && row.chief_thread_id === chiefThreadId && row.project_id === projectId && row.branch === branch);
    if (owner) throw new Error(`Branch ${branch} is owned by worker ${owner.thread_id}: use chief_review (workerThreadId: ${owner.thread_id}).`);
    return dedupe(JSON.stringify(["branch", chiefThreadId, projectId, branch]), async () => {
      const duplicate = existingBranchReview.get(chiefThreadId, projectId, branch) as Row | undefined;
      if (duplicate) return { threadId: duplicate.thread_id, title: duplicate.title, created: false, reply: startedReply(false, duplicate.title, duplicate.thread_id) };
      const hostId = await host.projectHost(projectId);
      const prepared = await managedSpawn.prepare(projectId, { role: "reviewer", hostId });
      try {
        const title = `Review · ${branch}`;
        const prompt = branchReviewBrief({ branch, pullRequestRef, focus, acceptedGaps, chiefThreadId, commands: host.commands });
        const permissionMode = await deps.permissionModeFor?.(chiefThreadId, hostId, projectId, prepared.execution.providerId) ?? null;
        const thread = await managedSpawn.launch(prepared, {
          projectId,
          environment: {
            type: "host",
            hostId,
            workspace: { type: "managed-worktree", baseBranch: { kind: "named" as const, name: branch } },
          },
          title, prompt,
          extra: permissionMode ? { permissionMode } : {},
        }, { role: "reviewer", chiefThreadId, branch, prUrl: pullRequestRef }, (threadId) => {
          deps.recordReviewModel?.(
            { thread_id: threadId, project_id: projectId, role: "reviewer" },
            JSON.stringify({ reviewer: formatModelSelection(prepared.execution) }),
          );
        });
        const modelNote = prepared.execution.providerId && prepared.execution.model ? ` Model: ${formatModelSelection(prepared.execution)}.` : "";
        return { threadId: thread.id, title, created: true, reply: `${startedReply(true, title, thread.id)}${modelNote}` };
      } catch (error) {
        deps.refundPoolModels?.([prepared.execution]);
        throw error;
      }
    });
  }

  return { startReview, startBranchReview };
}
