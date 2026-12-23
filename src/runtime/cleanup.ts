import { cleanupEligible, cleanupIndex, deleteSafeBranch, ownedBranch, taskPullRequests } from "../forge/cleanup";
import { clip } from "../core/text";
import { bounded } from "./exec";
import { BUSY_STATUSES } from "./constants";
import { forgeEnv, prMerged } from "../forge/forge";
import type { HostEnvironment } from "../host/port";
import { defaultSource } from "./settings";
import type { Ctx } from "./context";

export function createCleanup(ctx: Ctx) {
  const { bb, db, ledger, store } = ctx;
  /** bb waits 5 min, then retries a failed teardown after 1, 2, 4 and 8 min with hooks of up to 15 min each. */
  const TEARDOWN_LIMIT_MS = 60 * 60_000;
  const MISSING = /not found|404/i;
  const CLEANUP_ATTEMPTS = 3;
  /** How long a job waits on a busy root or live descendants before it gives up on that thread. */
  const CLEANUP_WAIT_MS = 60 * 60_000;
  /** bb's undo window after an archive: its worktree and storage are untouched until it passes. */
  const CLEANUP_GRACE_MS = 5 * 60_000;
  const CLEANUP_READ_MS = 15_000;
  const CLEANUP_CALL_MS = 30_000;
  /** Forge merge answers per pull request. A merged answer is kept (newest 500); any other answer, or none, is re-asked after 5 minutes. */
  const MERGE_RECHECK_MS = 5 * 60_000;
  const MERGE_CACHE_MAX = 500;
  const MERGE_LOOKUPS_PER_PASS = 10;
  /** Of those, how many existing archive/branch jobs may spend first on their merge recheck; what they leave goes to new candidates. */
  const JOB_LOOKUP_SHARE = 5;
  const mergeCache = new Map<string, { merged: boolean; head: string | null; at: number }>();
  let lookupsLeft = 0;
  /** The cached or freshly asked merge answer, or null when unknown (lookup budget spent, forge failed, or re-ask not due). */
  async function mergeOf(url: string, cwd: string | null, signal?: AbortSignal) {
    const known = mergeCache.get(url);
    if (known && (known.merged || Date.now() - known.at < MERGE_RECHECK_MS)) return known;
    if (lookupsLeft <= 0) return null;
    lookupsLeft--;
    const answer = await bounded(() => prMerged(url, cwd, signal), CLEANUP_CALL_MS, signal).catch(() => null);
    if (signal?.aborted) return null; // an abandoned lookup caches nothing
    mergeCache.delete(url);
    mergeCache.set(url, { merged: answer?.merged ?? false, head: answer?.head ?? null, at: Date.now() });
    if (mergeCache.size > MERGE_CACHE_MAX) mergeCache.delete(mergeCache.keys().next().value!);
    return answer;
  }
  const rowTargets = (id: string) => ledger.targets(id).map((target) => ({ worker_thread_id: target.worker_thread_id, pr_url: target.pr_url }));
  /** True when every pull request tied to the row is known merged; a row with none passes. */
  async function prsMerged(id: string, index: ReturnType<typeof cleanupIndex>, cwd: string | null, signal?: AbortSignal) {
    const row = index.byId.get(id);
    if (!row) return !store.get(id); // no managed row: cleanupStep ends the job; an unread row list keeps it
    for (const url of taskPullRequests(row, index, rowTargets)) if (!(await mergeOf(url, cwd, signal))?.merged) return false;
    return true;
  }
  type CleanupStep = "archive" | "teardown" | "branch" | "storage" | "done";
  interface CleanupJob {
    thread_id: string; chief_thread_id: string; project_id: string; environment_id: string | null; branch: string | null; step: CleanupStep;
    step_at: number; archived_at: number | null; attempts: number; last_error: string | null; outcome: string | null; created_at: number; updated_at: number;
  }
  /** Where a step's third failure lands: the safe outcome (nothing destructive follows a failed archive) and what the alert tells Chief. */
  const CLEANUP_FAILURE: Record<Exclude<CleanupStep, "done">, { next: "storage" | "done"; outcome: string; left: string; recover: (job: CleanupJob, detail: string) => string }> = {
    archive: { next: "done", outcome: "kept: archive failed", left: "the thread, its branch and its storage are untouched",
      recover: (job) => ctx.host.commands.archive(job.thread_id) },
    teardown: { next: "storage", outcome: "branch kept: environment unreadable", left: "the bb/ branch (bb's worktree state is unknown)",
      recover: (job) => ctx.host.commands.envShow(job.environment_id ?? "<environment id>") },
    branch: { next: "storage", outcome: "branch kept: lookup or git failed", left: "the local bb/ branch",
      recover: (job) => `git branch -D ${job.branch ?? "<branch>"} (only after confirming origin holds its commits)` },
    storage: { next: "done", outcome: "storage kept", left: "the thread storage",
      recover: (job, detail) => `${ctx.host.commands.clearStorage(job.thread_id)}${/plugin|method/i.test(detail) && /not found|unknown|not installed|disabled/i.test(detail) ? " (enable the storage-retention plugin first)" : ""}` },
  };

  const deliver = (key: string, signal?: AbortSignal) =>
    void ctx.deliverAlert(key, signal).catch((error) => bb.log.warn(`Cleanup alert ${key} will be retried: ${String(error)}`));

  /** Moves a job to its next step in one UPDATE, with the alert that goes with the move in the same transaction. Delivery is
   * not awaited: the outbox row is durable and retryAlerts re-sends it. */
  function cleanupMove(signal: AbortSignal | undefined, job: CleanupJob, step: CleanupStep, change: { outcome?: string; archivedAt?: number; environmentId?: string | null; branch?: string | null } = {}, alert?: { key: string; message: string }) {
    const key = db.transaction(() => {
      const now = Date.now();
      db.prepare(`UPDATE cleanup_jobs SET step=?, step_at=?, attempts=0, last_error=NULL, outcome=COALESCE(?, outcome), archived_at=COALESCE(?, archived_at),
        environment_id=COALESCE(?, environment_id), branch=COALESCE(?, branch), updated_at=? WHERE thread_id=?`).run(
        step, now, change.outcome ?? null, change.archivedAt ?? null, change.environmentId ?? null, change.branch ?? null, now, job.thread_id,
      );
      return alert ? ctx.writeAlert(store.get(job.thread_id)!, alert.key, alert.message) : null;
    })();
    if (key) deliver(key, signal);
  }

  /** Counts a failed attempt; the third moves the job to the step's safe outcome and tells Chief, in one transaction. */
  function cleanupFail(job: CleanupJob, error: unknown, signal?: AbortSignal) {
    const detail = clip(error instanceof Error ? error.message : String(error), 500);
    if (job.step === "done") return;
    if (job.attempts + 1 < CLEANUP_ATTEMPTS) {
      db.prepare(`UPDATE cleanup_jobs SET attempts=attempts+1, last_error=?, updated_at=? WHERE thread_id=?`).run(detail, Date.now(), job.thread_id);
      return;
    }
    const failure = CLEANUP_FAILURE[job.step];
    const recover = failure.recover(job, detail);
    cleanupMove(signal, job, failure.next, { outcome: failure.outcome }, {
      key: `cleanup-${job.step}-failed:alert`,
      message: `Cleanup of ${job.thread_id} failed at the ${job.step} step after ${CLEANUP_ATTEMPTS} attempts: ${clip(detail, 200)}. Left in place: ${failure.left}. Recover by hand: ${recover}.`,
    });
  }

  /** The thread as bb has it now, or null when it is gone or deleted. Any other read error throws. */
  async function cleanupRead(threadId: string, signal?: AbortSignal) {
    try {
      const thread = await bounded(() => ctx.host.threads.get(threadId), CLEANUP_READ_MS, signal);
      return thread.deletedAt === null ? thread : null;
    } catch (error) {
      if (MISSING.test(String(error))) return null;
      throw error;
    }
  }

  /** One supervisor-tick pass over the post-approval cleanup: enqueue the threads of positively approved, completed tasks, then
   * move each open job one step. Archive comes first and only when bb's recursive archive cannot reach any other live thread; the
   * branch and the storage follow bb's own teardown and grace. Every failure is bounded: three attempts, then one alert and a
   * safe outcome. One job's error never skips another. With the setting off nothing runs and jobs are kept as they are.
   * An aborted `signal` is the abandoned supervisor tick: every read and call goes through `bounded` with it, so no new one starts,
   * its deadlines clear, and nothing is recorded from a result or an error that arrives after it. A call already dispatched may finish. */
  async function observeCleanup(signal?: AbortSignal) {
    if (!ctx.state.cleanupActive || signal?.aborted) return;
    let eligible = new Set<string>();
    let index = cleanupIndex([]);
    lookupsLeft = JOB_LOOKUP_SHARE;
    try {
      index = cleanupIndex(store.all());
      eligible = cleanupEligible(index, (id) => ledger.targets(id).map((target) => target.worker_thread_id));
      // A thread with a job in any step would be a no-op enqueue: skip it before it spends a lookup. Newest finished first, so old open PRs cannot starve new ones.
      const queued = new Set((db.prepare(`SELECT thread_id FROM cleanup_jobs`).all() as { thread_id: string }[]).map((job) => job.thread_id));
      // Phase 1: oldest archive/branch jobs warm their merge answers within their share, so new candidates cannot starve them.
      const proving = db.prepare(`SELECT thread_id FROM cleanup_jobs WHERE step IN ('archive','branch') ORDER BY created_at ASC, rowid ASC`).all() as { thread_id: string }[];
      for (const job of proving) {
        if (signal?.aborted || lookupsLeft <= 0) break;
        await prsMerged(job.thread_id, index, null, signal);
      }
      if (signal?.aborted) return;
      lookupsLeft += MERGE_LOOKUPS_PER_PASS - JOB_LOOKUP_SHARE;
      // Phase 2: enqueue.
      const pending = [...eligible].filter((id) => !queued.has(id)).sort((a, b) => store.get(b)!.updated_at - store.get(a)!.updated_at);
      const insert = db.prepare(`INSERT OR IGNORE INTO cleanup_jobs (thread_id, chief_thread_id, project_id, step, step_at, created_at, updated_at) VALUES (?, ?, ?, 'archive', ?, ?, ?)`);
      const now = Date.now();
      for (const id of pending) {
        if (signal?.aborted) return;
        const merged = await prsMerged(id, index, null, signal);
        if (signal?.aborted) return; // an interrupted lookup answers "not merged" or "no pull request": enqueue nothing from it
        if (!merged) continue;
        const row = store.get(id)!;
        insert.run(id, row.chief_thread_id, row.project_id, now, now, now);
      }
    } catch (error) {
      bb.log.error(`Cleanup could not enqueue approved threads this tick: ${String(error)}`);
    }
    if (signal?.aborted) return;
    try {
      const jobs = db.prepare(`SELECT * FROM cleanup_jobs WHERE step <> 'done' ORDER BY created_at ASC, rowid ASC`).all() as CleanupJob[];
      for (const job of jobs) {
        if (signal?.aborted) return;
        try {
          // Archive and branch deletion wait for the forge to report every tied pull request merged; unknown keeps the job for a later pass.
          if ((job.step === "archive" || job.step === "branch") && !(await prsMerged(job.thread_id, index, null, signal))) {
            if (signal?.aborted) return;
            continue;
          }
          if (signal?.aborted) return;
          await cleanupStep(job, eligible, signal);
        } catch (error) {
          if (signal?.aborted) return;
          try { cleanupFail(job, error, signal); }
          catch (inner) { bb.log.error(`Cleanup of ${job.thread_id} could not record a failure at the ${job.step} step (${String(error)}): ${String(inner)}`); }
        }
      }
    } catch (error) {
      bb.log.error(`Cleanup could not read its jobs this tick: ${String(error)}`);
    }
  }

  async function cleanupStep(job: CleanupJob, eligible: Set<string>, signal?: AbortSignal) {
    const id = job.thread_id;
    const row = store.get(id);
    if (!row) return cleanupMove(signal, job, "done", { outcome: "kept: no managed row" });
    const label = `${row.role} “${row.title}” (${id})`;
    const waited = Date.now() - job.step_at;
    const finish = (outcome: string, alert?: { key: string; message: string }) => cleanupMove(signal, job, "done", { outcome }, alert);

    if (job.step === "archive") {
      const live = await cleanupRead(id, signal);
      if (!live) return finish("deleted");
      if (live.pinnedAt !== null) return finish("kept: pinned");
      let archivedAt = live.archivedAt;
      let environmentId = live.environmentId ?? null;
      if (archivedAt === null) {
        if (BUSY_STATUSES.has(live.status)) return waited > CLEANUP_WAIT_MS ? finish("kept: in use") : undefined;
        // bb's archive is recursive over children, hidden forks and lifecycle dependents with no check of their own: archive only a thread whose closure is itself.
        const closure = async (threadId: string) => {
          const [summary, children, forks] = await Promise.all([
            bounded(() => ctx.host.threads.childSummary(threadId), CLEANUP_READ_MS, signal),
            bounded(() => ctx.host.threads.list({ parentThreadId: threadId, includeHidden: true, limit: 100 }), CLEANUP_READ_MS, signal),
            bounded(() => ctx.host.threads.list({ sourceThreadId: threadId, includeHidden: true, limit: 100 }), CLEANUP_READ_MS, signal),
          ]);
          const liveOthers = (page: typeof children) => page.length >= 100 || page.some((other) => other.id !== threadId && other.archivedAt === null && other.deletedAt === null);
          return { children, self: summary.unarchivedDescendantCount === 0 && !liveOthers(children) && !liveOthers(forks) };
        };
        const { children, self } = await closure(id);
        if (row.role === "reviewer") {
          // A reviewer whose LLM skipped archiving its idle lens helpers would otherwise hold it for 60 minutes; the next tick re-reads fresh data.
          let archivedHelpers = 0;
          for (const child of children) {
            if (child.id === id || child.archivedAt !== null || child.deletedAt !== null || store.get(child.id)) continue;
            const helper = await bounded(() => ctx.host.threads.get(child.id), CLEANUP_READ_MS, signal);
            if (!helper.title?.startsWith("Review helper: ") || BUSY_STATUSES.has(helper.status)) continue;
            // A helper that owns other live threads stays: its archive would take them too, and the reviewer then stays on the kept path.
            if (!(await closure(child.id)).self) continue;
            await bounded(() => ctx.host.threads.archive(child.id), CLEANUP_CALL_MS, signal);
            archivedHelpers++;
          }
          if (archivedHelpers) return;
        }
        if (!self) {
          if (waited <= CLEANUP_WAIT_MS) return;
          return finish("kept: live descendants", {
            key: "cleanup-scope-kept:alert",
            message: `Cleanup of ${label} did not archive it: other live threads would be archived with it (children, forks or dependents) and they stayed live for 60 minutes. Left in place: the thread, its branch and its storage. Archive it yourself when they are done: ${ctx.host.commands.archive(id)}.`,
          });
        }
        const archived = await bounded(() => ctx.host.threads.archive(id), CLEANUP_CALL_MS, signal);
        const extra = archived.archivedThreadIds.filter((other) => other !== id);
        if (extra.length) {
          const key = ctx.enqueueAlert(row, "cleanup-scope-extra:alert", `Cleaning up ${label} archived ${extra.length} other thread(s) with it: ${extra.join(", ")}. Restore each with: ${extra.map((other) => ctx.host.commands.unarchive(other)).join("; ")}.`);
          deliver(key, signal);
        }
        const after = await bounded(() => ctx.host.threads.get(id), CLEANUP_READ_MS, signal);
        if (after.archivedAt === null) throw new Error("the archive call returned but the thread is not archived");
        archivedAt = after.archivedAt;
        environmentId = after.environmentId ?? environmentId;
      }
      // Step-out: the thread's own bb/ branch, only when its worktree environment is read and its name is owned by this job's Chief and project.
      let branch: string | null = null;
      let unreadable: string | null = null;
      if (environmentId) {
        try {
          const environment = await bounded(() => ctx.host.environments.get(environmentId!), CLEANUP_READ_MS, signal);
          const owns = (threadId: string) => { const owner = store.get(threadId); return eligible.has(threadId) && owner?.chief_thread_id === job.chief_thread_id && owner?.project_id === job.project_id; };
          branch = environment.isWorktree ? ownedBranch(environment.branchName, owns) : null;
        } catch (error) { unreadable = clip(String(error), 200); }
      }
      if (signal?.aborted) return; // an abandoned read is not "unreadable": record nothing
      return cleanupMove(signal, job, branch ? "teardown" : "storage", { archivedAt, environmentId, branch, outcome: unreadable ? "branch kept: environment unreadable" : undefined }, unreadable ? {
        key: "cleanup-branch-kept:alert",
        message: `Cleanup of ${label} archived it but could not read its environment ${environmentId} (${unreadable}), so its bb/ branch was not touched. Left in place: the branch. Inspect: ${ctx.host.commands.envShow(environmentId!)}.`,
      } : undefined);
    }

    // Every later step belongs to the archive generation it recorded: an unarchive, or an unarchive and a re-archive, ends the job.
    const generation = job.archived_at;
    if (generation === null) throw new Error("no archive time recorded for this job");
    if (job.step === "storage" && Date.now() < generation + CLEANUP_GRACE_MS) return;
    const live = await cleanupRead(id, signal);
    if (!live) return finish("kept: thread deleted");
    if (live.archivedAt !== generation) return finish("kept: unarchived");

    if (job.step === "teardown") {
      let environment: HostEnvironment | null = null;
      try {
        environment = await bounded(() => ctx.host.environments.get(job.environment_id!), CLEANUP_READ_MS, signal);
      } catch (error) {
        if (!MISSING.test(String(error))) throw error; // a read error is never proof that the environment is gone
      }
      // One job per shared worktree owns each action: the first to reach it claims it, the others end at storage with no alert. "In use" claims nothing.
      const shared = (action: "branch" | "trouble" | "stuck") => {
        const claim = db.transaction(() => {
          db.prepare(`INSERT OR IGNORE INTO cleanup_environment_claims (environment_id, action, thread_id, at) VALUES (?, ?, ?, ?)`).run(job.environment_id, action, id, Date.now());
          return db.prepare(`SELECT thread_id FROM cleanup_environment_claims WHERE environment_id=? AND action=?`).get(job.environment_id, action) as { thread_id: string };
        })();
        if (claim.thread_id === id) return false;
        cleanupMove(signal, job, "storage", { outcome: `worktree shared: ${action} handled by ${claim.thread_id}` });
        return true;
      };
      if (!environment || environment.status === "destroyed" || environment.lifecycle.phase === "destroyed" || environment.hostLifecycle === "removed") return shared("branch") ? undefined : cleanupMove(signal, job, "branch");
      const teardown = environment.lifecycle.teardown;
      const trouble = teardown?.message?.startsWith("Needs recovery:") ? teardown.message
        : environment.hostLifecycle === "cleanup-failed" && teardown?.status !== "running" ? `bb reports cleanup-failed${teardown?.message ? `: ${teardown.message}` : ""}` : null;
      const left = `Left in place: the bb/ branch ${job.branch} and the worktree. Inspect: ${ctx.host.commands.envShow(job.environment_id!)}.`;
      if (trouble) return shared("trouble") ? undefined : cleanupMove(signal, job, "storage", { outcome: "branch kept: teardown trouble" }, { key: "cleanup-teardown-trouble:alert", message: `Cleanup of ${label}: bb could not remove its worktree environment: ${clip(trouble, 300)}. ${left}` });
      if (Date.now() - generation <= TEARDOWN_LIMIT_MS) return;
      if (environment.lifecycle.phase === "active") return cleanupMove(signal, job, "storage", { outcome: "branch kept: environment in use" });
      if (shared("stuck")) return;
      return cleanupMove(signal, job, "storage", { outcome: "branch kept: teardown stuck" }, { key: "cleanup-teardown-stuck:alert", message: `Cleanup of ${label}: bb has not removed its worktree environment 60 minutes after the archive (${environment.lifecycle.phase}/${environment.hostLifecycle}). ${left}` });
    }

    if (job.step === "branch") {
      const [project, primaryHostId] = await Promise.all([
        bounded(() => ctx.host.projects.get(job.project_id), CLEANUP_READ_MS, signal),
        bounded(() => ctx.host.machines.primaryId(), CLEANUP_READ_MS, signal),
      ]);
      const source = defaultSource(project);
      const kept = (reason: string, alert = false) => cleanupMove(signal, job, "storage", { outcome: `branch kept: ${reason}` }, alert ? {
        key: "cleanup-branch-kept:alert",
        message: `Cleanup of ${label} kept its bb/ branch ${job.branch}: ${reason}. Left in place: the local branch. Delete it yourself with git branch -D ${job.branch} once you have confirmed origin holds its commits.`,
      } : undefined);
      if (!source?.hostId) return kept("no source host recorded for the project", true);
      if (!source.path) return kept("the project has no checkout path");
      if (source.hostId !== primaryHostId) return kept("the project checkout is on a remote host, not the plugin server");
      // A worker or spec-writer row carries its chain's pr_url; a reviewer's PRs come from the workers it covered.
      const urls = [...new Set([row.pr_url, ...ledger.targets(id).map((target) => store.get(target.worker_thread_id)?.pr_url)].filter((url): url is string => !!url))];
      const mergedHeads = urls.length
        ? async () => (await Promise.all(urls.map((url) => mergeOf(url, source.path!, signal)))).flatMap((merged) => merged?.merged && merged.head ? [merged.head] : [])
        : undefined;
      const result = await bounded(() => deleteSafeBranch({ cwd: source.path!, env: forgeEnv(), branch: job.branch!, deadlineMs: CLEANUP_CALL_MS, mergedHeads, stopped: () => !!signal?.aborted }), 2 * CLEANUP_CALL_MS + 5_000, signal);
      if ("error" in result) throw new Error(result.error);
      if ("kept" in result) return kept(result.kept, true);
      return cleanupMove(signal, job, "storage", { outcome: "deleted" in result ? `branch deleted${result.note ? ` (${result.note})` : ""}` : "branch already gone" });
    }

    // storage
    const since = Number(ctx.metaValue("artifact_fallbacks_since") ?? NaN); // Number(null) is 0: a missing key must fail closed
    const fallback = db.prepare(`SELECT 1 FROM artifact_fallbacks WHERE thread_id=?`).get(id);
    // A fallback leaves Chief's artifacts in this storage; before tracking began the history is unknown, so that fails closed too.
    if (fallback || !(row.created_at >= since)) {
      return finish("storage kept: evidence", {
        key: "cleanup-evidence-kept:alert",
        message: `Cleanup of ${label} kept its thread storage: ${fallback ? `Chief's artifacts for it were written there (the ${ctx.host.commands.hostName} data dir was unknown)` : "it was created before Chief tracked that, so its artifacts may be there"}. Left in place: the storage. Clear it yourself once nothing there is needed: ${ctx.host.commands.clearStorage(id)}.`,
      });
    }
    const extras = ctx.host.extras;
    if (!extras) return finish("storage kept"); // a host that cannot clear storage leaves it
    await bounded(() => extras.clearStorage(id), CLEANUP_CALL_MS, signal);
    return finish("cleaned");
  }
  return { CLEANUP_READ_MS, observeCleanup };
}

