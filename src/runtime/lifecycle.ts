import { createReportIntake } from "../report/reportIntake";
import { type ManagedRow } from "../types";
import { clip } from "../core/text";
import { spawnMetadataSchema } from "../tools/shapes";
import { transientFailure } from "./util";
import { stallThresholdMs } from "./core";
import type { ThreadInput } from "./artifacts";
import type { Ctx } from "./context";

const RECONCILE_INTERVAL_MS = 30_000;
// BB marks the plugin degraded when a service has not settled 5 s after the abort.
export const STOP_GRACE_MS = 3_000;

export function createLifecycle(ctx: Ctx) {
  const { bb, db, ledger, settings, store } = ctx;
  /** The caller's managed row. While insertThread has not run yet, `pending` holds the row recovered from spawn-seeded
   * metadata and nothing is written: the caller persists it with insertThread once it has decided to proceed. */
  async function lookupRow(threadId: string, callerProjectId: string): Promise<{ row?: ManagedRow; pending?: ThreadInput }> {
    const row = store.get(threadId);
    if (row) return { row };
    // configure() already falls back to pluginMetadata seeded at spawn time
    // because insertThread only runs after threads.spawn resolves; a report can
    // land in that same gap for a brand-new thread. Recover the same seed here
    // instead of throwing, so exposing the tool and executing it close together.
    // Only this plugin's own spawns are trusted: host.threads.metadata (src/host/bb.ts) returns null for any other thread.
    const live = await ctx.host.threads.get(threadId).catch(() => null);
    const seeded = live ? spawnMetadataSchema.safeParse(await ctx.host.threads.metadata(live).catch(() => null)) : undefined;
    if (!seeded?.success) return {};
    return {
      pending: {
        threadId,
        role: seeded.data.role,
        projectId: live?.projectId ?? callerProjectId,
        chiefThreadId: seeded.data.chiefThreadId ?? null,
        planMode: seeded.data.planMode ?? null,
        replacesThreadId: seeded.data.replacesThreadId ?? null,
        title: live?.title ?? live?.titleFallback ?? threadId,
        state: "active",
        status: live?.status ?? "active",
      },
    };
  }

  /** The caller's managed row, persisting a spawn-seeded recovery at once. */
  async function managedRow(threadId: string, callerProjectId: string) {
    const { row, pending } = await lookupRow(threadId, callerProjectId);
    if (pending) {
      if (!store.get(threadId)) store.insert(pending);
      return store.get(threadId);
    }
    return row;
  }

  const intake = createReportIntake({
    commands: ctx.host.commands, store, ledger, planReview: ctx.planReview, lookupRow, writePlan: ctx.writePlan, writeArtifact: ctx.writeArtifact, writeAlert: ctx.writeAlert, resolvePlannerWaitingEscalations: ctx.resolvePlannerWaitingEscalations, alertChief: ctx.alertChief, enqueueVerdictComments: ctx.enqueueVerdictComments, enqueueBlockedComment: ctx.enqueueBlockedComment,
    appendPlanLog: ctx.appendPlanLog, recordedCommands: (...a) => ctx.recordedCommands(...a), reportStamp: ctx.reportStamp,
    readEpic: (threadId) => ctx.readStorageFile(threadId, "epic.md"),
    readFacts: (threadId) => ctx.plannerFacts(threadId), snapshot: (...a) => ctx.snapshot(...a),
    actionLine: (current) => ctx.nextAction(current, true) ?? ctx.waveWaitLine(current)
      ?? (current.role === "researcher" ? "Research is advisory: use its findings, check anything doubtful against the code, and note any failures or partial answers it reports. Nothing to review or complete." : null)
      ?? "Inspect live evidence with chief_inspect and choose: continue, review, complete, or escalate to the user.",
    warn: (message) => bb.log.warn(message),
    event: ctx.observe.event,
  });

  function stateFromLive(row: ManagedRow, status: string) {
    // Complete is Chief's decision, not a live status: nothing the thread does later reopens it.
    if (row.state === "complete") return "complete";
    if (status === "error") return "failed";
    if (["ready", "blocked", "complete"].includes(row.state)) return row.state;
    if (["active", "starting", "pending", "stopping"].includes(status)) return status;
    return "idle";
  }

  async function reconcileThread(row: ManagedRow, sectionId: string | undefined, signal?: AbortSignal) {
    const stopped = () => !!signal?.aborted;
    let thread;
    try {
      thread = await ctx.host.threads.get(row.thread_id);
    } catch (error) {
      // shortcut: the message is the only 404 signal; upgrade when the SDK exposes a status.
      if (/^HTTP 404\b/.test(error instanceof Error ? error.message : String(error))) {
        if (stopped()) return false;
        store.batch(() => store.markDeleted(row.thread_id, Date.now()), signal);
        return true;
      }
      bb.log.warn(`Transient thread read failure for ${row.thread_id}; will retry: ${String(error)}`);
      return false;
    }
    // An abandoned supervisor tick writes nothing from a read that settled after it was abandoned.
    if (stopped()) return false;
    const now = Date.now();
    if (thread.deletedAt !== null) {
      store.batch(() => store.markDeleted(row.thread_id, now), signal);
      return true;
    }
    if (thread.archivedAt !== null) {
      if (row.state === "archived") return true;
      store.batch(() => store.markArchived(row.thread_id, thread.status, now), signal);
      return true;
    }
    if (thread.sectionId !== sectionId || thread.visibility !== "visible") {
      try {
        await ctx.host.extras?.file(row.thread_id, { sectionId, visibility: "visible" });
      } catch (error) {
        bb.log.warn(`Transient thread filing failure for ${row.thread_id}; will retry: ${String(error)}`);
      }
    }
    if (stopped()) return false;
    // The reads above may have spanned a report or lifecycle event: decide from the row as it is now (#127), never the one captured before them.
    const current = store.get(row.thread_id);
    if (!current) return true;
    row = current;
    const parentChanged = !!thread.parentThreadId && row.parent_thread_id !== thread.parentThreadId;
    const nextState = stateFromLive(row, thread.status) as ManagedRow["state"];
    // Unchanged: skip the write and the reload, which recomputes every Chief's checklist.
    if (!parentChanged && nextState === row.state && thread.status === row.status && (nextState !== "active" || row.active_since !== null)) return true;
    const enteringActive = nextState === "active" && row.state !== "active";
    // One reload covers the parent write and the state write.
    store.batch(() => {
      if (parentChanged) store.setParent(row.thread_id, thread.parentThreadId!, now);
      store.syncLive({
        threadId: row.thread_id, state: nextState, status: thread.status,
        activeSince: nextState === "active" ? (row.state === "active" ? row.active_since ?? now : now) : null,
        enteringActive, now,
      });
    }, signal);
    return true;
  }

  async function reconcile(signal?: AbortSignal) {
    const stopped = () => !!signal?.aborted;
    const sectionId = await ctx.ensureSection(stopped);
    // A complete or deleted row never changes state again (stateFromLive), so only open rows cost a read.
    for (const row of store.all()) {
      if (stopped()) return;
      if (row.state !== "deleted" && row.state !== "complete") await reconcileThread(row, sectionId, signal);
    }
    if (stopped()) return;
    const projects = new Set(store.all().map((row) => row.project_id));
    const configured = (await settings.get()).chiefProject;
    if (stopped()) return;
    if (configured) projects.add(configured);
    for (const projectId of projects) {
      if (stopped()) return;
      await ctx.readRules(projectId, stopped);
    }
  }

  async function lifecycle(kind: string, thread: { id: string; status?: string }, lastText?: string | null) {
    // Before the early returns: the blocker may be unmanaged, hidden, or already complete.
    if ((kind === "idle" || kind === "failed") && ctx.state.pendingReady) void ctx.sweep();
    const row = store.get(thread.id);
    if (!row) return;
    // Complete is final: an archive (often Chief's own auto-archive) keeps the row complete, so a
    // planner waiting on its final-wave worker still sees it complete; only a delete moves it.
    if (row.state === "complete" && kind !== "deleted") return;
    const now = Date.now();
    if (row.role === "chief") {
      const state = kind === "active" ? "active"
        : kind === "idle" ? "idle"
          : kind === "failed" ? "failed"
            : kind === "archived" ? "archived" : "deleted";
      if (state === "active") {
        // active_cycle counts a Chief's turns and active_since marks the turn start, so per-turn receipts and the active stall work.
        const enteringActive = row.state !== "active";
        store.markActive(thread.id, thread.status ?? "active", enteringActive ? now : row.active_since ?? now, enteringActive, now);
      } else store.recordState(thread.id, state, thread.status ?? state, now);
      ctx.alertCoordinator(store.get(thread.id)!, { kind: "state" });
      return;
    }
    if (kind === "active") {
      const enteringActive = row.state !== "active";
      store.markActive(thread.id, thread.status ?? "active", enteringActive ? now : row.active_since ?? now, enteringActive, now);
      return;
    }
    const observed = kind === "idle" ? "idle" : kind === "failed" ? "failed" : kind === "archived" ? "archived" : "deleted";
    const state = observed === "idle" && ["ready", "blocked", "complete"].includes(row.state) ? row.state : observed;
    store.recordState(thread.id, state, thread.status ?? observed, now);
    // Parent notifications are `stuck`, so BB no longer reports a turn that ended without chief_report: Chief hears it here, once per cycle.
    if (kind === "idle" && turnMissingReport(store.get(row.thread_id)!)) {
      const text = lastText || await ctx.lastOutput(row.thread_id);
      await ctx.alertChief(row, `noreport:${row.active_cycle}`, [
        `${row.role} “${row.title}” (${row.thread_id}) finished its turn without a chief_report.`,
        `Last message: ${text ? clip(text, 400) : "(none available)"}`,
        "Inspect it with chief_inspect, then chief_continue it asking for its chief_report, or decide yourself.",
      ].join("\n"));
    }
    if (kind !== "failed" || !row.chief_thread_id) return;
    const failure = await ctx.lastProviderError(thread.id);
    const transient = failure && transientFailure(failure.text);
    if (!failure || !transient) {
      // ponytail: a repeated failed event while already failed is the same failure, not a second one.
      if (row.state !== "failed") {
        store.countError(thread.id);
      }
      // `error:` never `failed:`, so the legacy backfill never copies a non-transient failure; the outbox dedupes per cycle.
      if (!db.prepare(`SELECT 1 FROM alert_outbox WHERE dedupe_key=?`).get(`${row.thread_id}:error:${row.active_cycle}`)) ctx.observe.event("thread_failed", row, failure?.text);
      await ctx.alertChief(row, `error:${row.active_cycle}`, [
        `${row.role} “${row.title}” (${row.thread_id}) failed.`,
        ...(failure ? [`Provider error: ${clip(failure.text, 400)}`] : ["No provider error was recorded."]),
        ctx.rerouteSteps(row),
      ].join("\n"));
      return;
    }
    const { usageLimit, resetSeconds } = transient;
    const unrecorded = ctx.recordFailure(row, "provider", usageLimit ? "usage_limit" : "connection");
    const cooling = usageLimit ? await ctx.noteCooldown(thread.id, failure) : null;
    const hostId = cooling && row.role === "reviewer" ? await ctx.projectHostId(row.project_id) : null;
    const hasAlternateReviewer = Boolean(cooling && row.role === "reviewer" && ctx.hasAlternatePoolModel("reviewer", hostId, cooling));
    const resetAt = resetSeconds === null ? null : failure.at + resetSeconds * 1000;
    const minutes = resetAt === null ? null : Math.max(1, Math.ceil((resetAt - Date.now()) / 60_000) + 1);
    const backoff = minutes !== null ? `${minutes}m` : usageLimit ? "15m" : "2m";
    await ctx.alertChief(row, `failed:${row.active_cycle}`, [
      `${row.role} “${row.title}” (${row.thread_id}) failed on a transient provider error: ${usageLimit ? "provider usage limit (HTTP 429)" : "connection/provider error"}.`,
      `Provider error: ${clip(failure.text, 400)}`,
      ...(!usageLimit ? [] : resetAt !== null
        ? [`Usage limit resets at ${new Date(resetAt).toISOString()} (about ${minutes} min from now).`]
        : ["The error does not say when the usage limit resets."]),
      ...(cooling ? [`New chief_delegate/chief_review/chief_plan/chief_consult/chief_research work on ${cooling.providerId}/${cooling.model} is refused until ${new Date(cooling.until).toISOString()}; other models on ${cooling.providerId} stay usable.`] : []),
      hasAlternateReviewer
        ? `Other models in the Reviewer pool are still available: call chief_review again to start a fresh reviewer on another model from the pool, or retry this same thread after the reset with: ${ctx.host.commands.retry(row.thread_id, backoff, "usage limit reset")}`
        : `Do not spawn a replacement: a fresh thread on the same provider and model hits the same error. Retry this same thread with: ${ctx.host.commands.retry(row.thread_id, backoff, usageLimit ? "usage limit reset" : "transient provider error")}`,
      "If the retry fails the same way again, escalate to the user (wait for the limit or switch provider/model) instead of retrying again.",
      ...(unrecorded ? [unrecorded] : []),
    ].join("\n"));
  }
  /** The one answer to "did this row's current turn end idle without a chief_report": the alert, its retry check and chief_roster all ask it.
   * Every chief_report (an `active` one too) writes a `report:<cycle>:` outbox row and delivered rows are kept, so the answer is stable. */
  function turnMissingReport(row: ManagedRow): boolean {
    return row.role !== "chief" && !!row.chief_thread_id && row.state === "idle"
      && !db.prepare(`SELECT 1 FROM alert_outbox WHERE dedupe_key LIKE ?`).get(`${row.thread_id}:report:${row.active_cycle}:%`);
  }
  return { intake, lifecycle, managedRow, reconcile, reconcileThread, turnMissingReport };
}

export function registerLifecycle(ctx: Ctx) {
  const { bb, settings, store } = ctx;
  bb.events.on("thread.active", ({ thread }) => ctx.lifecycle("active", thread));
  bb.events.on("thread.idle", ({ thread, lastAssistantText }) => ctx.lifecycle("idle", thread, lastAssistantText));
  bb.events.on("thread.failed", ({ thread }) => ctx.lifecycle("failed", thread));
  bb.events.on("thread.archived", ({ thread }) => ctx.lifecycle("archived", thread));
  bb.events.on("thread.deleted", ({ thread }) => ctx.lifecycle("deleted", thread));

  async function supervisorTick(abandon: AbortSignal) {
    const stopped = () => abandon.aborted;
    try {
      if (stopped()) return;
      await ctx.reconcile(abandon);
      if (stopped()) return;
      await ctx.sweep(abandon); // safety net for idle events missed across a reload, or a blocker archived without idling
      if (stopped()) return;
      await ctx.adoptPendingHandovers(abandon); // a Chief an abandoned tick spawned: its handover belongs to this live tick, before the orphan loop would spawn another
      if (stopped()) return;
      const values = await settings.get();
      if (stopped()) return;
      ctx.state.cleanupActive = values.cleanupApproved;
      const threshold = stallThresholdMs(values);
      const now = Date.now();
      for (const row of store.all()) {
        if (stopped()) return;
        if (row.role === "chief" || row.state !== "active" || row.active_since === null) continue;
        // A planner waiting on the user has no timeout.
        if (row.waiting_on_user === 1) continue;
        const elapsed = now - row.active_since;
        if (elapsed < threshold) continue;
        const hard = elapsed >= 2 * threshold;
        if ((hard ? row.stop_alerted_cycle : row.stall_alerted_cycle) === row.active_cycle) continue;
        // Every tick until sent re-enters here; the primary key keeps one row.
        const unrecorded = ctx.recordFailure(row, hard ? "hard_stall" : "stall", null);
        const output = await ctx.lastOutput(row.thread_id);
        if (stopped()) return;
        const minutes = Math.round(threshold / 60_000);
        const sent = await ctx.alertChief(row, `stall:${row.active_cycle}${hard ? ":hard" : ""}`, [
          `${row.role} “${row.title}” (${row.thread_id}) has been active for ${Math.round(elapsed / 60_000)} minutes${hard ? `, twice the ${minutes}-minute stall threshold` : ` (stall threshold ${minutes})`}.`,
          `Last output: ${output ? clip(output, 400) : "(none available)"}`,
          hard
            ? "Stop it now with chief_stop unless that output shows it finishing. Its worktree and branch are kept."
            : `Inspect it with chief_inspect. If it is progressing, leave it. If it is stuck or looping, chief_stop it: its worktree and branch are kept. At ${2 * minutes} minutes you will be told to stop it.`,
          ctx.rerouteSteps(row),
          ...(unrecorded ? [unrecorded] : []),
        ].join("\n"), abandon);
        if (stopped()) return;
        if (sent) {
          store.batch(() => store.markStallAlerted(row.thread_id, row.active_cycle, hard ? row.active_cycle : row.stop_alerted_cycle), abandon);
        }
      }
      if (stopped()) return;
      for (const row of store.all()) if (ctx.isLinkedChild(row)) ctx.alertCoordinator(row, { kind: "stalled", thresholdMs: threshold }, abandon);
      // Hand an archived or deleted Chief's open work to the project's live Chief, starting
      // one if none is left. A failed Chief is not replaced: a failed turn is recoverable
      // (touchCallerChief), and its next event returns it to idle or active. Alerts from
      // open work follow the work; an alert whose source is already finished is not worth
      // a new Chief the user just deleted.
      const orphanedChiefs = store.all().filter((row) =>
        row.role === "chief" && (row.state === "archived" || row.state === "deleted")
        && store.all().some((child) => child.chief_thread_id === row.thread_id && !["failed", "deleted", "archived", "complete"].includes(child.state)));
      if (stopped()) return;
      for (const orphaned of orphanedChiefs) {
        if (stopped()) return;
        const next = await ctx.ensureChief(orphaned.project_id, abandon);
        if (stopped()) return;
        if (next.threadId === orphaned.thread_id) continue;
        // Work never moves to a Chief of another Coordinator: that case gets a dedicated successor.
        if (ctx.compatibleSuccessor(orphaned, store.get(next.threadId))) ctx.handOver(orphaned.thread_id, next.threadId, orphaned.project_id, abandon);
        else await ctx.replaceChief(orphaned, abandon);
        if (stopped()) return;
      }
      // Replace terminal Chiefs and retarget their queued alerts before any
      // pending delivery is attempted.
      if (stopped()) return;
      await ctx.retryAlerts(abandon);
      if (stopped()) return;
      await ctx.observeCleanup(abandon);
      if (stopped()) return;
      void ctx.forgeComments.drain();
    } catch (error) {
      bb.log.warn(`Supervisor reconciliation failed: ${String(error)}`);
    }
  }

  bb.background.service("supervisor", {
    async start(signal) {
      const wake = () => new Promise<void>((resolve) => {
        if (signal.aborted) return resolve();
        const timer = setTimeout(resolve, RECONCILE_INTERVAL_MS);
        signal.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
      });
      while (!signal.aborted) {
        // Aborting `abandon` stops new steps and clears the tick's in-flight alert deadlines.
        const abandon = new AbortController();
        // Terminal catch: an abandoned tick may throw after BB invalidates the handle.
        const tick = supervisorTick(abandon.signal).catch(() => {});
        let graceTimer: ReturnType<typeof setTimeout> | undefined;
        let release = () => {};
        const grace = new Promise<void>((resolve) => { release = resolve; });
        const onAbort = () => { graceTimer = setTimeout(() => { abandon.abort(); release(); }, STOP_GRACE_MS); graceTimer.unref?.(); };
        if (signal.aborted) onAbort();
        else signal.addEventListener("abort", onAbort, { once: true });
        await Promise.race([tick, grace]);
        signal.removeEventListener("abort", onAbort);
        clearTimeout(graceTimer);
        if (signal.aborted) return;
        await wake();
      }
    },
  });

  settings.onChange((next) => {
    ctx.state.cleanupActive = next.cleanupApproved;
  });}

