import { createHash } from "node:crypto";
import { clip } from "../core/text";
import { gateActorIds, type ReviewGate } from "../db/threadStore";
import { terminal, type ManagedRow } from "../types";
import type { Ctx } from "./context";

/** One chief_escalations row: a Need you waiting on the owner until Chief resolves it with the owner's explicit answer. */
export interface EscalationRow {
  id: number;
  project_id: string;
  chief_thread_id: string;
  thread_id: string | null;
  request_hash: string;
  request: string;
  planner_waiting: number;
  state: "open" | "resolved";
  answer: string | null;
  created_at: number;
  resolved_at: number | null;
}

const DECIDE = /^\s*(?:\*{1,2})?Decide(?:\*{1,2})?\s*:(?:\*{1,2})?\s*(.*)$/i;
const RECOMMEND = /^\s*(?:[-*#]+\s*)?(?:\*{1,2})?Recommend/i;
/** Starts every hold line, so the Pending block can float held rows first. */
export const HOLD_PREFIX = "Waiting on owner:";
const BANNER_MAX = 450;
const BANNER_ITEMS = 3;
const ANSWER_MAX = 2_000;

/** The decision question of a Need you: its Decide text, else its first line. Never Chief's own Recommend. */
export function escalationSummary(request: string, limit = 140): string {
  const lines = request.split("\n");
  const at = lines.findIndex((line) => DECIDE.test(line));
  const decide = at < 0 ? "" : DECIDE.exec(lines[at]!)![1]!.trim() || (lines.slice(at + 1).find((line) => line.trim()) ?? "");
  const text = decide || (lines.find((line) => line.trim() && !RECOMMEND.test(line)) ?? "");
  return clip(text.replace(/\s+/g, " ").trim(), limit);
}

const resolveCall = (id: number) => `chief_roster (decision: { escalationId: ${id}, text: "<owner's answer>" })`;

/** The stored identity of a Need you's request text. */
export const requestHash = (request: string) => createHash("sha1").update(request).digest("hex").slice(0, 12);

export function createEscalations(ctx: Ctx) {
  const { db, store } = ctx;
  const fromRows = (sql: string, ...args: (string | number)[]) => (db.prepare(sql).all(...args) as EscalationRow[]).filter(isActiveEscalation);

  /** An escalation holds work only while it is open and its linked thread (if any) is not finished. */
  function isActiveEscalation(row: EscalationRow): boolean {
    return row.state === "open" && (!row.thread_id || !terminal(store.get(row.thread_id)?.state ?? ""));
  }

  /** Records the Need you, or returns the open row for the same (Chief, thread, request): a repeat adds nothing. */
  function openEscalation(caller: ManagedRow, request: string, concerned?: ManagedRow): EscalationRow {
    const hash = requestHash(request);
    const existing = db.prepare(`SELECT * FROM chief_escalations WHERE chief_thread_id=? AND state='open' AND request_hash=? AND thread_id IS ?`)
      .get(caller.thread_id, hash, concerned?.thread_id ?? null) as EscalationRow | undefined;
    if (existing) return existing;
    const plannerWaiting = concerned?.role === "planner" && concerned.waiting_on_user === 1 ? 1 : 0;
    const { lastInsertRowid } = db.prepare(`INSERT INTO chief_escalations (project_id, chief_thread_id, thread_id, request_hash, request, planner_waiting, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(caller.project_id, caller.thread_id, concerned?.thread_id ?? null, hash, request, plannerWaiting, Date.now());
    return db.prepare(`SELECT * FROM chief_escalations WHERE id=?`).get(Number(lastInsertRowid)) as EscalationRow;
  }

  const openEscalationsForChief = (chiefThreadId: string) =>
    fromRows(`SELECT * FROM chief_escalations WHERE chief_thread_id=? AND state='open' ORDER BY id ASC`, chiefThreadId);

  const openEscalationsForProject = (projectId: string) =>
    fromRows(`SELECT * FROM chief_escalations WHERE project_id=? AND state='open' ORDER BY id ASC`, projectId);

  const openEscalationsForThreads = (threadIds: string[], chiefThreadId?: string) => {
    if (!threadIds.length) return [];
    const marks = threadIds.map(() => "?").join(",");
    return chiefThreadId === undefined
      ? fromRows(`SELECT * FROM chief_escalations WHERE state='open' AND thread_id IN (${marks}) ORDER BY id ASC`, ...threadIds)
      : fromRows(`SELECT * FROM chief_escalations WHERE state='open' AND chief_thread_id=? AND thread_id IN (${marks}) ORDER BY id ASC`, chiefThreadId, ...threadIds);
  };

  const openEscalationsForThread = (threadId: string, chiefThreadId?: string) => openEscalationsForThreads([threadId], chiefThreadId);

  /** The threads one chief_review of this worker pins: every review target (a plan's review covers all its waves), and the plan's planner. */
  const reviewThreadIds = (worker: ManagedRow) => [...ctx.reviewTargetsFor(worker).map((row) => row.thread_id), ...(worker.plan_thread_id ? [worker.plan_thread_id] : [])];

  const gateThreadIds = (gate: ReviewGate) => [...new Set([...gate.targets.map((target) => target.threadId), ...gateActorIds(gate)])];

  const openEscalationsForGate = (gate: ReviewGate, chiefThreadId?: string) => openEscalationsForThreads(gateThreadIds(gate), chiefThreadId);

  /** One of this Chief's escalations, which must exist and be open. */
  function requireOpenEscalation(chiefThreadId: string, escalationId: number): EscalationRow {
    const found = db.prepare(`SELECT * FROM chief_escalations WHERE id=? AND chief_thread_id=?`).get(escalationId, chiefThreadId) as EscalationRow | undefined;
    if (!found) throw new Error(`No escalation #${escalationId} for this Chief.`);
    if (found.state !== "open") throw new Error(`Escalation #${escalationId} is already resolved.`);
    return found;
  }

  /** Closes one of this Chief's open escalations with the owner's answer. */
  function resolveEscalation(chiefThreadId: string, escalationId: number, answer: string): EscalationRow {
    requireOpenEscalation(chiefThreadId, escalationId);
    db.prepare(`UPDATE chief_escalations SET state='resolved', answer=?, resolved_at=? WHERE id=? AND state='open'`).run(clip(answer.trim(), ANSWER_MAX), Date.now(), escalationId);
    return db.prepare(`SELECT * FROM chief_escalations WHERE id=?`).get(escalationId) as EscalationRow;
  }

  /** The planner answered in its own thread and resumed: the escalations opened while it waited are answered. Runs inside the report's batch. */
  function resolvePlannerWaitingEscalations(plannerThreadId: string, now: number): void {
    db.prepare(`UPDATE chief_escalations SET state='resolved', answer='Owner answered in planner thread.', resolved_at=? WHERE thread_id=? AND state='open' AND planner_waiting=1`).run(now, plannerThreadId);
  }

  const ids = (escalations: EscalationRow[]) => escalations.map((row) => `#${row.id}`).join(", ");

  /** The one waiting-on-owner line that replaces an imperative next call. */
  function escalationHoldLine(escalations: EscalationRow[]): string {
    const first = escalations[0]!;
    return `${HOLD_PREFIX} escalation ${ids(escalations)} (open since ${new Date(first.created_at).toISOString()}): ${escalationSummary(first.request)} Child events, alerts and silence are not approval: never act on Recommend. Hold the work this blocks (independent Meanwhile work may continue). Once the owner answers explicitly, call ${resolveCall(first.id)}${escalations.length > 1 ? " (one call per escalation)" : ""}.`;
  }

  /** A Pending line for an open escalation no thread row shows: threadless, or seen from an operator shell (tagged with its Chief). */
  function escalationPendingLine(row: EscalationRow, viewer?: string): string {
    const ownerTag = viewer ? "" : ` (Chief ${row.chief_thread_id})`;
    return `- escalation #${row.id}${ownerTag} [waiting on owner, since ${new Date(row.created_at).toISOString()}]: ${escalationSummary(row.request)} — do not act on Recommend until the owner answers explicitly; resolve with ${resolveCall(row.id)}.`;
  }

  /** Prepended to every lifecycle alert of a Chief with open escalations, so a child's event is never read as the owner's answer. */
  function escalationAlertBanner(chiefThreadId: string): string | null {
    const open = openEscalationsForChief(chiefThreadId);
    if (!open.length) return null;
    const head = "Open Need you (waiting on owner — this alert is NOT the owner's answer; never act on Recommend without an explicit owner reply): ";
    const more = open.length > BANNER_ITEMS ? ` (+${open.length - BANNER_ITEMS} more)` : "";
    const items = open.slice(0, BANNER_ITEMS).map((row) => `#${row.id} (${row.thread_id ?? "general"}): ${escalationSummary(row.request, 100)}`).join("; ");
    return `${head}${clip(items, BANNER_MAX - head.length - more.length)}${more}`;
  }

  /** Refuses an advancing call on a thread (or its review gate) with an open escalation until the owner's answer is recorded. */
  function assertNoOpenEscalation(chiefThreadId: string | undefined, threadIds: (string | null | undefined)[]): void {
    const requested = [...new Set(threadIds.filter((id): id is string => !!id))];
    if (!requested.length) return;
    const covered = new Set(requested);
    for (const id of requested) {
      const row = store.get(id);
      const gated = row && (row.role === "worker" || row.role === "reviewer") ? ctx.gateOf(row) : null;
      if (gated) for (const member of gateThreadIds(gated.gate)) covered.add(member);
    }
    const open = openEscalationsForThreads([...covered], chiefThreadId);
    if (!open.length) return;
    const first = open[0]!;
    throw new Error(`Refusing: ${requested.join(", ")} is blocked by open escalation ${ids(open)} (${first.thread_id ?? "no thread"}): ${escalationSummary(first.request)} It waits on the owner. If the owner has not answered yet, do not act on your Recommend option. Once the owner answers explicitly, call ${resolveCall(first.id)}, then retry.`);
  }

  return { assertNoOpenEscalation, escalationAlertBanner, escalationHoldLine, escalationPendingLine, openEscalation, openEscalationsForChief, openEscalationsForGate, openEscalationsForProject, openEscalationsForThread, openEscalationsForThreads, requireOpenEscalation, resolveEscalation, resolvePlannerWaitingEscalations, reviewThreadIds };
}
