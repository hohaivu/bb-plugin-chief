import { randomBytes } from "node:crypto";
import { scrub } from "./scrub";
import type { Ctx } from "../runtime/context";

/** The columns a ledger row takes from a thread row; a ManagedRow satisfies it. */
export interface EventRow {
  thread_id?: string | null;
  project_id?: string | null;
  role?: string | null;
  plan_thread_id?: string | null;
  plan_wave?: number | null;
}

/** One local ledger of failures, review outcomes and nudges (chief_events). */
export function createObserve(ctx: Ctx) {
  const { bb, db } = ctx;
  const insert = db.prepare(`INSERT INTO chief_events (event_id, at, project_id, thread_id, role, plan_thread_id, plan_wave, kind, detail) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);

  /** Inserts one row synchronously, so a caller's transaction rolls it back. */
  function event(kind: string, row: EventRow, detail?: string | null) {
    const clean = detail == null ? null : scrub(detail).slice(0, 300);
    try {
      insert.run(randomBytes(16).toString("hex"), Date.now(), row.project_id ?? null, row.thread_id ?? null, row.role ?? null, row.plan_thread_id ?? null, row.plan_wave ?? null, kind, clean);
    } catch (error) {
      bb.log.warn(`Could not record a ${kind} event: ${String(error)}`);
    }
  }

  return { observe: { event } };
}
