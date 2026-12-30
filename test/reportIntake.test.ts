import { afterEach, describe, expect, test, vi } from "vitest";
import { bbCommands } from "../src/host/bb";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { checkPlan, contractsOf, createReportIntake, sectionOf, type ReportIntakeAdapters } from "../src/report/reportIntake";
import { briefGaps } from "../src/report/briefGaps";
import { createReviewLedger } from "../src/review/reviewLedger";
import { createPlanReview } from "../src/plan/planReview";
import { BUSY_STATUSES } from "../src/runtime/constants";
import { MIGRATIONS } from "../src/db/migrations";
import { heads, parentOf } from "../src/plan/waveSchedule";
import { wave } from "./harness";
import type { ManagedRow, ReportParams } from "../src/types";
import { createThreadStore, type ThreadInsert } from "../src/db/threadStore";
import { createObserve } from "../src/observe/events";
import type { Ctx } from "../src/runtime/context";

// Contract (docs/specs/report-intake.md, Target): createReportIntake(adapters).report is the one owner of chief_report
// acceptance and publication. Required state commits in one store.batch before any optional step (Next line, recorded
// commands, verdict file, stamp, report file), the guarded attach always runs once, and a refusal writes nothing.
// The real thread store and review ledger run on SQLite with the plugin's real migrations. The other adapters are
// recording fakes; the forge comment content and the alert outbox belong to server.ts, so their fakes write a row
// into a scratch table / alert_outbox only so that "committed" can be read back.

const disposals: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (disposals.length) await disposals.pop()!();
});

let hostCount = 0;
const flush = () => new Promise((resolve) => setTimeout(resolve, 20));
const never = () => new Promise<never>(() => {});

function world(over: Partial<ReportIntakeAdapters> = {}) {
  const { bb, harness } = createFakePluginHost({ pluginId: `intake-${++hostCount}` });
  disposals.push(() => harness.lifecycle.dispose());
  const db = bb.storage.database();
  bb.storage.migrate(db, MIGRATIONS);
  db.prepare(`CREATE TABLE fake_comments (reviewer_thread_id TEXT, seq INTEGER, verdict TEXT)`).run();
  const store = createThreadStore<ManagedRow>(db, { onReload() {} });
  const realLedger = createReviewLedger<ManagedRow>(db, store.get, store, { busy: () => false });

  const log: string[] = [];
  const writes: { name: string; content: string }[] = [];
  const attached: unknown[][] = [];
  const delivered: { key: string; message: string }[] = [];
  const warned: string[] = [];
  const planLog: unknown[] = [];
  const count = (table: string) => (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
  const rowOf = (id: string) => db.prepare(`SELECT * FROM managed_threads WHERE thread_id=?`).get(id) as Record<string, unknown>;
  /** What is readable at this moment: the report counter and the required rows. */
  const committed = (id: string) => `seq=${rowOf(id)?.report_seq} verdicts=${count("reviewer_verdicts")} comments=${count("fake_comments")} pending=${count("alert_outbox")}`;
  const stores = () => ({
    managed: db.prepare(`SELECT * FROM managed_threads ORDER BY thread_id`).all(),
    verdicts: db.prepare(`SELECT * FROM reviewer_verdicts`).all(),
    alerts: db.prepare(`SELECT * FROM alert_outbox`).all(),
    comments: db.prepare(`SELECT * FROM fake_comments`).all(),
    planLog: [...planLog],
  });

  const pendingRows = new Map<string, ThreadInsert<ManagedRow["role"], ManagedRow["state"]>>();
  const adapters: ReportIntakeAdapters = {
    commands: bbCommands,
    store: {
      ...store,
      batch: (fn) => { log.push("batch:start"); const result = store.batch(fn); log.push("batch:end"); return result; },
      reserveReport: (report) => { log.push(`reserveReport`); return store.reserveReport(report); },
      attachReportFiles: (...args) => { log.push("attachReportFiles"); attached.push(args); store.attachReportFiles(...args); },
    },
    ledger: {
      ...realLedger,
      recordVerdict: (row, verdict, seq, now) => { log.push(`recordVerdict verdicts=${count("reviewer_verdicts")}`); realLedger.recordVerdict(row, verdict, seq, now); },
    },
    planReview: createPlanReview<ManagedRow>(store.all, store.get, (status) => BUSY_STATUSES.has(status)),
    lookupRow: async (id) => { log.push("lookupRow"); const row = store.get(id); return row ? { row } : { pending: pendingRows.get(id) }; },
    writePlan: async (_id, _project, _plan, mirrorFor) => { log.push(mirrorFor ? "writePlan(mirror)" : "writePlan"); return [{ path: "/plans/plan-1.md" }, { path: "/plans/plan-2.md" }]; },
    writeArtifact: async (id, _project, name, content) => { log.push(`writeArtifact ${name} [${committed(id)}]`); writes.push({ name, content }); return `/storage/${id}/${name}`; },
    writeAlert: (row, key, message) => {
      log.push(`writeAlert ${key}`);
      db.prepare(`INSERT INTO alert_outbox (dedupe_key, target_thread_id, source_thread_id, message, created_at) VALUES (?, ?, ?, ?, ?)`).run(`${row.thread_id}:${key}`, row.chief_thread_id, row.thread_id, message, 1);
    },
    alertChief: async (_row, key, message) => { log.push("alertChief"); delivered.push({ key, message }); return true; },
    enqueueVerdictComments: (row, seq, verdict) => {
      log.push(`enqueueVerdictComments verdicts=${count("reviewer_verdicts")}`);
      db.prepare(`INSERT INTO fake_comments VALUES (?, ?, ?)`).run(row.thread_id, seq, verdict);
    },
    enqueueBlockedComment: () => { log.push("enqueueBlockedComment"); },
    appendPlanLog: (_row, entries) => { log.push("appendPlanLog"); planLog.push(...entries); },
    actionLine: () => { log.push("actionLine"); return "Next: continue."; },
    recordedCommands: async () => { log.push("recordedCommands"); return []; },
    reportStamp: async () => { log.push("reportStamp"); return "Read at abc1234"; },
    readEpic: async () => null,
    readFacts: async () => "## Facts\n- fixture fact\n",
    snapshot: async (id, _project, name, source) => { writes.push({ name, content: await source() }); return { path: `/storage/${id}/${name}` }; },
    warn: (message) => { warned.push(message); },
    event: createObserve({ bb, db } as unknown as Ctx).observe.event,
    ...over,
  };
  const intake = createReportIntake(adapters);

  let clock = 0;
  const seed = (threadId: string, role: ManagedRow["role"], over: Partial<ThreadInsert<ManagedRow["role"], ManagedRow["state"]>> = {}, columns: Record<string, unknown> = {}) => {
    store.insert({ threadId, role, projectId: "proj", chiefThreadId: "chief1", title: threadId, state: "active", ...over });
    db.prepare(`UPDATE managed_threads SET created_at=? WHERE thread_id=?`).run(++clock, threadId);
    for (const [column, value] of Object.entries(columns)) db.prepare(`UPDATE managed_threads SET ${column}=? WHERE thread_id=?`).run(value, threadId);
    store.reload?.();
  };
  /** A reviewer r1 for worker w1, with one review target. */
  const seedReviewer = () => {
    seed("w1", "worker");
    seed("r1", "reviewer", { workerThreadId: "w1" });
    db.prepare(`INSERT INTO review_targets (reviewer_thread_id, worker_thread_id, report_seq, head_sha) VALUES ('r1', 'w1', 1, 'abc')`).run();
  };
  return { db, store, intake, log, writes, attached, delivered, warned, planLog, count, rowOf, stores, seed, seedReviewer, pendingRows };
}

const finding = { file: "a.ts", line: 3, severity: "blocking", message: "wrong" } as const;
const REQUEST_CHANGES: ReportParams = { state: "ready", verdict: "request_changes", result: "Blocking problem in a.ts.", findings: [finding] };
const APPROVE: ReportParams = { state: "ready", verdict: "approve", result: "Ships.", findings: [] };

describe("owner order: required state commits before any optional step", () => {
  test("a reviewer request_changes report runs lookup, one batch, then the optional steps in order", async () => {
    const w = world();
    w.seedReviewer();

    const received = await w.intake.report("r1", REQUEST_CHANGES, "proj");

    expect(received).toBe(true);
    // Each write adapter logs what is already readable when it runs: reserveReport precedes the ledger.
    expect(w.log).toEqual([
      "lookupRow",
      "batch:start",
      "reserveReport",
      "recordVerdict verdicts=0",
      "enqueueVerdictComments verdicts=1",
      "writeAlert report:1:pending-1",
      "batch:end",
      "actionLine",
      "writeArtifact verdict-1.md [seq=1 verdicts=1 comments=1 pending=1]",
      "attachReportFiles",
      "alertChief",
    ]);
    expect(w.rowOf("r1")).toMatchObject({ report_seq: 1, verdict: "request_changes", verdict_path: "/storage/r1/verdict-1.md", report_path: null });
    expect(w.attached).toEqual([["r1", 1, 0, "/storage/r1/verdict-1.md", null]]);
    expect(w.delivered).toHaveLength(1);
    expect(w.delivered[0]!.key).toMatch(/^report:1:[0-9a-f]{16}$/);
  });

  test("a failed verdict write never removes the committed rows; attach runs once without a path and the alert says so", async () => {
    const w = world({ writeArtifact: async () => { throw new Error("disk full"); } });
    w.seedReviewer();

    await expect(w.intake.report("r1", REQUEST_CHANGES, "proj")).resolves.toBe(true);

    expect(w.rowOf("r1")).toMatchObject({ report_seq: 1, state: "ready", verdict: "request_changes", verdict_path: null });
    expect(w.count("reviewer_verdicts")).toBe(1);
    expect(w.count("fake_comments")).toBe(1);
    expect(w.db.prepare(`SELECT dedupe_key FROM alert_outbox`).all()).toEqual([{ dedupe_key: "r1:report:1:pending-1" }]);
    expect(w.attached).toEqual([["r1", 1, 0, null, null]]);
    expect(w.delivered[0]!.message).toContain("Full report: could not write verdict-1.md (see the plugin log)");
    expect(w.warned).toEqual(["Could not write r1's verdict file: Error: disk full"]);
  });

  test.each([
    {
      name: "the verdict file",
      seed: (w: ReturnType<typeof world>) => w.seedReviewer(),
      thread: "r1",
      params: REQUEST_CHANGES,
      over: { writeArtifact: never },
      rows: { verdicts: 1, comments: 1 },
    },
    {
      name: "the recorded commands",
      seed: (w: ReturnType<typeof world>) => w.seed("w1", "worker"),
      thread: "w1",
      params: { state: "ready", result: "Done." } as ReportParams,
      over: { recordedCommands: never },
      rows: { verdicts: 0, comments: 0 },
    },
    {
      name: "the checkout stamp",
      seed: (w: ReturnType<typeof world>) => w.seed("s1", "researcher"),
      thread: "s1",
      params: { state: "ready", result: "Found it." } as ReportParams,
      over: { reportStamp: never },
      rows: { verdicts: 0, comments: 0 },
    },
    {
      name: "the report file",
      seed: (w: ReturnType<typeof world>) => w.seed("w1", "worker"),
      thread: "w1",
      params: { state: "ready", result: "x".repeat(900) } as ReportParams,
      over: { writeArtifact: never },
      rows: { verdicts: 0, comments: 0 },
    },
  ])("while $name never settles, the report columns, rows and pending alert are already committed", async ({ seed, thread, params, over, rows }) => {
    const w = world(over);
    seed(w);
    const settled = vi.fn();

    void w.intake.report(thread, params, "proj").then(settled, settled);
    await flush();

    expect(settled).not.toHaveBeenCalled();
    expect(w.rowOf(thread)).toMatchObject({ report_seq: 1, state: "ready", last_report_state: "ready" });
    expect(w.count("reviewer_verdicts")).toBe(rows.verdicts);
    expect(w.count("fake_comments")).toBe(rows.comments);
    expect(w.db.prepare(`SELECT dedupe_key FROM alert_outbox`).all()).toEqual([{ dedupe_key: `${thread}:report:1:pending-1` }]);
    // Nothing optional has finished: no attach and no delivery yet.
    expect(w.attached).toEqual([]);
    expect(w.delivered).toEqual([]);
    expect(w.log.indexOf("batch:end")).toBeGreaterThan(-1);
  });

  test("one transaction: a throw in a forge comment write rolls back the report, verdict rows and pending alert", async () => {
    const w = world({ enqueueVerdictComments: () => { throw new Error("comment write failed"); } });
    w.seedReviewer();
    const before = w.stores();

    await expect(w.intake.report("r1", REQUEST_CHANGES, "proj")).rejects.toThrow("comment write failed");

    expect(w.stores()).toEqual(before);
    expect(w.log).not.toContain("actionLine");
    expect(w.attached).toEqual([]);
    expect(w.delivered).toEqual([]);
  });
});

describe("await order by role", () => {
  test("a worker's long ready report: batch, Next line, recorded commands, report file, attach with seq and rev, delivery", async () => {
    const w = world();
    w.seed("w1", "worker", {}, { result_rev: 2 });

    await w.intake.report("w1", { state: "ready", result: "x".repeat(900) }, "proj");

    expect(w.log).toEqual([
      "lookupRow",
      "batch:start",
      "reserveReport",
      "recordVerdict verdicts=0",
      "writeAlert report:1:pending-1",
      "batch:end",
      "actionLine",
      "recordedCommands",
      "writeArtifact report-1.md [seq=1 verdicts=0 comments=0 pending=1]",
      "attachReportFiles",
      "alertChief",
    ]);
    expect(w.attached).toEqual([["w1", 1, 2, null, "/storage/w1/report-1.md"]]);
    expect(w.delivered[0]!.message).toContain("Full report: /storage/w1/report-1.md");
  });

  test("a short report writes no file but the guarded attach still runs once, and the failed report file is named in the alert", async () => {
    const short = world();
    short.seed("w1", "worker");
    await short.intake.report("w1", { state: "ready", result: "Done." }, "proj");
    expect(short.writes).toEqual([]);
    expect(short.attached).toEqual([["w1", 1, 0, null, null]]);

    const failing = world({ writeArtifact: async () => { throw new Error("nope"); } });
    failing.seed("w1", "worker");
    await failing.intake.report("w1", { state: "ready", result: "x".repeat(900) }, "proj");
    expect(failing.attached).toEqual([["w1", 1, 0, null, null]]);
    expect(failing.delivered[0]!.message).toContain("Full report: could not write report-1.md (see the plugin log)");
    expect(failing.warned).toEqual(["Could not write w1's report file: Error: nope"]);
    expect(failing.rowOf("w1")).toMatchObject({ report_seq: 1, state: "ready" });
  });

  test("a reviewer verdict never writes report-<seq>.md, even when its result is long; the alert points at the verdict file", async () => {
    const w = world();
    w.seedReviewer();

    await w.intake.report("r1", { ...APPROVE, result: "y".repeat(1200) }, "proj");

    expect(w.writes.map((file) => file.name)).toEqual(["verdict-1.md"]);
    expect(w.delivered[0]!.message).toContain("Full report: /storage/r1/verdict-1.md");
    expect(w.attached).toEqual([["r1", 1, 0, "/storage/r1/verdict-1.md", null]]);
  });

  test("a planner's plan write failure refuses the report after the pending row insert and before the batch", async () => {
    const w = world({ writePlan: async () => { throw new Error("plan disk full"); } });
    w.pendingRows.set("p1", { threadId: "p1", role: "planner", projectId: "proj", chiefThreadId: "chief1", title: "p1", state: "active" });

    await expect(w.intake.report("p1", { state: "ready", plan: PLAN, result: "Planned." }, "proj")).rejects.toThrow("plan disk full");

    expect(w.rowOf("p1")).toMatchObject({ report_seq: 0 });
    expect(w.log).toEqual(["lookupRow"]);
    expect(w.count("alert_outbox")).toBe(0);
  });

  test("a planner's Chief mirror runs before the batch and its failure only warns; the stamp is read after the commit", async () => {
    let mirrors = 0;
    const w = world({
      writePlan: async (_id, _project, _plan, mirrorFor) => {
        if (mirrorFor) { mirrors += 1; throw new Error("no chief storage"); }
        return [{ path: "/plans/plan-1.md" }, { path: "/plans/plan-2.md" }];
      },
    });
    w.seed("p1", "planner");

    await w.intake.report("p1", { state: "ready", plan: PLAN, result: "Planned." }, "proj");

    expect(mirrors).toBe(1);
    expect(w.warned).toEqual(["Could not mirror p1's plan into Chief's storage: Error: no chief storage"]);
    expect(w.rowOf("p1")).toMatchObject({ report_seq: 1, state: "ready" });
    expect(JSON.parse(w.rowOf("p1").plan_waves as string)).toHaveLength(2);
    expect(w.log.indexOf("batch:start")).toBeLessThan(w.log.indexOf("reportStamp"));
    expect(w.log.slice(-4)).toEqual(["actionLine", "reportStamp", "attachReportFiles", "alertChief"]);
    expect(w.log.filter((entry) => entry === "recordedCommands")).toEqual([]);
  });

  test("a valid-body plan wave without dependsOn is refused before any plan file or plan_waves write", async () => {
    let writes = 0;
    const w = world({ writePlan: async () => { writes += 1; return [{ path: "/plans/plan-1.md" }]; } });
    w.seed("p1", "planner");
    const plan = [{ body: `${wave(1)}\n\n## What we're NOT doing\n- x`, dependsOn: [] }, { body: wave(2) }];

    await expect(w.intake.report("p1", { state: "ready", plan, result: "Planned." }, "proj")).rejects.toThrow("plan wave 2 dependsOn is missing");

    expect(writes).toBe(0);
    expect(w.rowOf("p1")).toMatchObject({ report_seq: 0, plan_waves: null });
  });
});

const PLAN = [
  { body: "# Plan\n\n## Contracts to verify\n- Totals stay non-negative\n\n## What we're NOT doing\n- x", dependsOn: [] },
  { body: "# Wave 2\n\n## Contracts to verify\n- Totals exposed", dependsOn: [1] },
];

describe("a refusal writes nothing", () => {
  test.each([
    { name: "approve with a blocking finding", role: "reviewer", params: { ...APPROVE, findings: [finding] }, message: 'verdict is approve but findings has 1 "blocking" entry' },
    { name: "a reviewer ready report without findings", role: "reviewer", params: { state: "ready", verdict: "approve", result: "ok" }, message: "findings is missing; send [] when there are none." },
    { name: "findings on a worker", role: "worker", params: { state: "ready", result: "ok", findings: [] }, message: "findings is only for a reviewer's ready report (role is worker); remove it." },
  ] as const)("validation: $name", async ({ role, params, message }) => {
    const w = world();
    w.seedReviewer();
    w.seed("w2", "worker");
    const before = w.stores();

    await expect(w.intake.report(role === "reviewer" ? "r1" : "w2", params as ReportParams, "proj")).rejects.toThrow(`chief_report was not saved; fix all of these and call it once more:\n- ${message}`);

    expect(w.stores()).toEqual(before);
    expect(w.log).toEqual(["lookupRow"]);
  });

  test.each([
    { name: "a complete row", state: "complete", message: "Managed thread r1 is complete and can no longer report." },
    { name: "an archived row", state: "archived", message: "Managed thread r1 is archived and can no longer report." },
    { name: "a deleted row", state: "deleted", message: "Managed thread r1 is deleted and can no longer report." },
  ] as const)("eligibility: $name", async ({ state, message }) => {
    const w = world();
    w.seedReviewer();
    w.db.prepare(`UPDATE managed_threads SET state=? WHERE thread_id='r1'`).run(state);
    w.store.reload?.();
    const before = w.stores();

    await expect(w.intake.report("r1", APPROVE, "proj")).rejects.toThrow(message);

    expect(w.stores()).toEqual(before);
    expect(w.log).toEqual(["lookupRow"]);
  });

  test("eligibility: a chief row, and a thread with no row and no spawn metadata", async () => {
    const w = world();
    w.seed("c1", "chief");
    const before = w.stores();
    const message = "chief_report is available only in managed worker, planner, reviewer, and advisor threads.";

    await expect(w.intake.report("c1", { state: "ready", result: "x" }, "proj")).rejects.toThrow(message);
    await expect(w.intake.report("ghost", { state: "ready", result: "x" }, "proj")).rejects.toThrow(message);

    expect(w.stores()).toEqual(before);
  });

  test("a pending row from spawn metadata is inserted only once the report validates", async () => {
    const w = world();
    w.pendingRows.set("w9", { threadId: "w9", role: "worker", projectId: "proj", chiefThreadId: "chief1", title: "w9", state: "active" });

    const before = w.stores();

    await expect(w.intake.report("w9", { state: "ready" }, "proj")).rejects.toThrow("result is empty; a ready report needs a non-empty result.");
    expect(w.stores()).toEqual(before);
    expect(w.rowOf("w9")).toBeUndefined();
    expect(w.log).toEqual(["lookupRow"]);

    await w.intake.report("w9", { state: "ready", result: "Done." }, "proj");
    expect(w.rowOf("w9")).toMatchObject({ report_seq: 1, state: "ready" });
  });

  // Regression: a fresh planner's refused facts.md inserting the recovered row (the refusal ran after the insert).
  test("a pending planner's ready plan refused for facts.md inserts no row", async () => {
    const w = world({ readFacts: async () => { throw new Error("planner p9's facts.md is missing or empty"); } });
    w.pendingRows.set("p9", { threadId: "p9", role: "planner", projectId: "proj", chiefThreadId: "chief1", title: "p9", state: "active" });
    const before = w.stores();
    await expect(w.intake.report("p9", { state: "ready", result: "One wave.", plan: [{ body: `${wave(1)}\n\n## What we're NOT doing\n- x`, dependsOn: [] }] }, "proj")).rejects.toThrow(/facts\.md/);
    expect(w.stores()).toEqual(before);
    expect(w.rowOf("p9")).toBeUndefined();
  });

  // Regression: a pending epic planner's review request refused as a normal planner because the candidate lost its mode.
  test("a pending epic planner's review request is admitted as epic and inserts the row with its mode", async () => {
    const w = world();
    w.pendingRows.set("e9", { threadId: "e9", role: "planner", projectId: "proj", chiefThreadId: "chief1", title: "e9", state: "active", planMode: "epic" });
    await w.intake.report("e9", { state: "active", result: "Epic ready for review: /s/epic.md", epicReview: true }, "proj");
    expect(w.rowOf("e9")).toMatchObject({ plan_mode: "epic", plan_review: "requested" });
  });

  // Contract (docs/specs/report-intake.md, Target): a recovery candidate has no pull request or
  // branch, so it only becomes a row when none exists once the report validates. A launch row that landed while the lookup awaited
  // (its PR and branch are the unit's join keys) is kept as it is. The no-row case is the control: recovery still inserts.
  // Regression: an unconditional insert of the stale candidate, which upserts the keys to null and drops the thread out of its unit.
  test.each([
    { launched: false, row: { title: "w9", pr_url: null, branch: null } },
    { launched: true, row: { title: "Launched", pr_url: "https://github.com/acme/shop/pull/1", branch: "feat/x" } },
  ])("a recovery candidate that returns after the launch row landed (launched: $launched) leaves $row", async ({ launched, row }) => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const w = world({ lookupRow: async (id) => { await gate; return { pending: w.pendingRows.get(id) }; } });
    w.pendingRows.set("w9", { threadId: "w9", role: "worker", projectId: "proj", chiefThreadId: "chief1", title: "w9", state: "active" });

    const report = w.intake.report("w9", { state: "ready", result: "Done." }, "proj");
    if (launched) w.store.insert({ threadId: "w9", role: "worker", projectId: "proj", chiefThreadId: "chief1", title: "Launched", state: "active", prUrl: row.pr_url, branch: row.branch });
    release();

    expect(await report).toBe(true);
    expect(w.rowOf("w9")).toMatchObject({ ...row, report_seq: 1, state: "ready" });
  });
});

describe("reviewer findings at the owner", () => {
  const padded = [
    { file: "  a.ts  ", line: 3, severity: "blocking", message: "  wrong  ", fix: "  do it  " },
    { file: "b.ts", severity: "nit", message: "naming" },
  ] as const;

  test("a JSON-string findings and the same array store the same findings JSON and write the same verdict file, trimmed", async () => {
    const run = async (findings: ReportParams["findings"]) => {
      const w = world();
      w.seedReviewer();
      await w.intake.report("r1", { ...REQUEST_CHANGES, findings }, "proj");
      return { stored: w.rowOf("r1").findings, file: w.writes[0]!.content };
    };

    const fromArray = await run([...padded]);
    const fromString = await run(JSON.stringify(padded));

    expect(fromString).toEqual(fromArray);
    expect(JSON.parse(fromArray.stored as string)).toEqual([
      { file: "a.ts", line: 3, severity: "blocking", message: "wrong", fix: "do it" },
      { file: "b.ts", severity: "nit", message: "naming" },
    ]);
    expect(fromArray.file).toContain("- a.ts:3 — wrong (fix: do it)");
  });

  test.each([
    { count: 40, accepted: true },
    { count: 41, accepted: false },
  ])("$count findings: accepted is $accepted", async ({ count, accepted }) => {
    const w = world();
    w.seedReviewer();
    const before = w.stores();
    const findings = Array.from({ length: count }, (_, index) => ({ file: `f${index}.ts`, severity: index ? "nit" as const : "blocking" as const, message: "m" }));

    const report = w.intake.report("r1", { ...REQUEST_CHANGES, findings }, "proj");

    if (accepted) {
      await report;
      expect(JSON.parse(w.rowOf("r1").findings as string)).toHaveLength(40);
    } else {
      await expect(report).rejects.toThrow("findings has 41 entries; max 40.");
      expect(w.stores()).toEqual(before);
    }
  });
});

describe("in-batch writes by role", () => {
  test("an advisor's first advice resolves its plan's review", async () => {
    const w = world();
    w.seed("p1", "planner", {}, { plan_review: "required" });
    w.seed("a1", "advisor", { workerThreadId: "w1", planThreadId: "p1" });

    await w.intake.report("a1", { state: "ready", verdict: "approve", result: "Sound." }, "proj");

    expect(w.rowOf("p1").plan_review).toBe("approved");
    expect(w.rowOf("a1").advised_at).not.toBeNull();
  });

  test("an advisor's blocked report resolves the plan review to changes", async () => {
    const w = world();
    w.seed("p1", "planner", {}, { plan_review: "required" });
    w.seed("a1", "advisor", { planThreadId: "p1" });

    await w.intake.report("a1", { state: "blocked", blocker: "Cannot read.", recommendation: "Retry." }, "proj");

    expect(w.rowOf("p1").plan_review).toBe("changes");
  });

  test("a plan worker's fails merge keeps the newest 12 and move a repeated entry to the newest end; the plan log is the last write of the batch", async () => {
    const w = world();
    w.seed("w1", "worker", { planThreadId: "pl1" });
    const stored = Array.from({ length: 11 }, (_, index) => ({ text: `old${index + 1}`, scope: "s", basis: "b", at: index + 1 }));
    w.db.prepare(`UPDATE managed_threads SET fails=? WHERE thread_id='w1'`).run(JSON.stringify(stored));
    w.store.reload?.();
    const fresh = ["old3", "n1", "n2", "n3", "n4"].map((text) => ({ text, scope: "s", basis: "b" }));

    await w.intake.report("w1", { state: "ready", result: "## Deviations from plan\n\nNone", fails: fresh }, "proj");

    const merged = JSON.parse(w.rowOf("w1").fails as string) as { text: string }[];
    expect(merged.map((entry) => entry.text)).toEqual(["old5", "old6", "old7", "old8", "old9", "old10", "old11", "old3", "n1", "n2", "n3", "n4"]);
    expect(w.planLog).toEqual(fresh.map((entry) => ({ ...entry, kind: "FAIL" })));
    const batch = w.log.slice(w.log.indexOf("batch:start"), w.log.indexOf("batch:end"));
    expect(batch.at(-1)).toBe("appendPlanLog");
    expect(batch.indexOf("writeAlert report:1:pending-1")).toBeLessThan(batch.indexOf("appendPlanLog"));
  });
});

// Contract (docs/specs/report-intake.md, Section helper): sectionOf returns the untrimmed text under the first heading whose text
// starts with the name, up to the next heading of the same or a higher level; undefined without the heading. contractsOf is its trimmed form.
// Regression: trimming the section hides an indented first item from the count; stopping at a lower-level heading drops nested contracts.
describe("sectionOf", () => {
  test.each([
    ["keeps the first content line's indentation", "## Contracts to verify\n  - Indented item\n- First top-level item\n## Automated Verification\n- x", "  - Indented item\n- First top-level item\n"],
    ["stops at a heading of the same level", "## Contracts to verify\n- a\n## Other\n- b", "- a\n"],
    ["stops at a heading of a higher level", "## Contracts to verify\n- a\n# Top\n- b", "- a\n"],
    ["keeps text under lower-level headings", "## Contracts to verify\n- a\n### Detail\n- b\n## Other\n- c", "- a\n### Detail\n- b\n"],
    ["runs to the end without a later heading", "## Contracts to verify\n- a\n- b", "- a\n- b"],
    ["accepts any heading level, any case and leading whitespace", "\t#### CONTRACTS TO VERIFY (wave 2)\n- a", "- a"],
    ["takes the first matching heading", "## Contracts to verify\n- first\n## Contracts to verify\n- second", "- first\n"],
    ["is empty, not undefined, for a heading with no text", "## Contracts to verify\n## Other", ""],
  ])("%s", (_name, body, expected) => {
    expect(sectionOf(body, "contracts to verify")).toBe(expected);
  });

  test.each([
    ["no matching heading", "## Other\n- a"],
    ["bold text instead of a heading", "**Contracts to verify**\n- a"],
    ["a name that only continues the word", "## Contracts to verifying\n- a"],
    ["no space after the hashes", "##Contracts to verify\n- a"],
  ])("is undefined for %s", (_name, body) => {
    expect(sectionOf(body, "contracts to verify")).toBeUndefined();
  });

  test.each([
    ["nested and lower-level headings stay inside", "# Contracts to verify\n- a\n## Sub\n- b\n# Next\n- c", "- a\n## Sub\n- b"],
    ["leading and trailing blank lines are trimmed", "## Contracts to verify\n\n\n  - a  \n\n## Next", "- a"],
    ["a heading with no text is undefined", "## Contracts to verify\n   \n## Next", undefined],
    ["a missing heading is undefined", "# Wave 1\nWork", undefined],
    ["CRLF line endings keep their separators inside the trimmed text", "## Contracts to verify\r\n- a\r\n- b\r\n### Sub\r\n- c\r\n## Next\r\n- d", "- a\r\n- b\r\n### Sub\r\n- c"],
    ["CRLF: a fenced heading still ends the section (legacy scan)", "## Contracts to verify\r\n- a\r\n```\r\n## Example\r\n```\r\n- b", "- a\r\n```"],
    ["a fence holding mixed markers is not skipped (legacy scan)", "## Contracts to verify\n- a\n```\n~~~\n## Example\n```\n- b", "- a\n```\n~~~"],
  ])("contractsOf: %s", (_name, body, expected) => {
    expect(contractsOf(body)).toBe(expected);
  });
});

describe("review_lenses event and finding source", () => {
  // The production event writer on the test database: read chief_events back.
  const run = async (role: ManagedRow["role"], params: ReportParams, over: Partial<ReportIntakeAdapters> = {}) => {
    const w = world(over);
    w.seedReviewer();
    if (role !== "reviewer") w.seed("x1", role);
    const accepted = await w.intake.report(role === "reviewer" ? "r1" : "x1", params, "proj").catch((error: Error) => error.message);
    return { w, accepted, lenses: w.db.prepare(`SELECT thread_id, detail FROM chief_events WHERE kind = 'review_lenses'`).all() as { thread_id: string; detail: string }[] };
  };
  const LINES = "Done.\nLenses:\nSecurity: helper, auth.ts:3\nUX: reviewer\nNope: helper";

  test("a ready reviewer report with a Lenses line writes one review_lenses row with the picks", async () => {
    const { lenses } = await run("reviewer", { ...APPROVE, result: LINES });
    expect(lenses).toHaveLength(1);
    expect(lenses[0]!.thread_id).toBe("r1");
    expect(JSON.parse(lenses[0]!.detail)).toEqual({ helper: ["security"], reviewer: ["ux"] });
  });

  test("a failure later in the same report batch rolls back the review_lenses row and the report", async () => {
    // Inside the open transaction the row is already visible: an event written after commit, or before the batch, fails this test.
    let seenInBatch: unknown;
    const w = world({
      enqueueVerdictComments: () => {
        seenInBatch = { open: w.db.inTransaction, rows: w.db.prepare(`SELECT thread_id FROM chief_events WHERE kind = 'review_lenses'`).all() };
        throw new Error("comment queue down");
      },
    });
    w.seedReviewer();
    const accepted = await w.intake.report("r1", { ...APPROVE, result: LINES }, "proj").catch((error: Error) => error.message);
    const lenses = w.db.prepare(`SELECT thread_id FROM chief_events WHERE kind = 'review_lenses'`).all();
    expect(accepted).toContain("comment queue down");
    expect(seenInBatch).toEqual({ open: true, rows: [{ thread_id: "r1" }] });
    expect(lenses).toEqual([]);
    expect(w.count("reviewer_verdicts")).toBe(0);
    expect(w.rowOf("r1").report_seq).toBe(0);
  });

  test.each([
    { name: "no Lenses line", role: "reviewer" as const, params: APPROVE },
    { name: "a refused report", role: "reviewer" as const, params: { ...APPROVE, result: LINES, findings: [{ ...finding, severity: "nit" as const, source: "bogus" }] } },
    { name: "a worker", role: "worker" as const, params: { state: "ready" as const, result: LINES } },
  ])("$name writes no review_lenses row", async ({ role, params }) => {
    expect((await run(role, params)).lenses).toEqual([]);
  });

  test("source bogus is refused with a per-field error and nothing saved", async () => {
    const { w, accepted } = await run("reviewer", { ...APPROVE, findings: [{ ...finding, severity: "nit", source: "bogus" }] });
    expect(accepted).toContain("findings[0].source is \"bogus\"");
    expect(w.rowOf("r1").findings).toBeNull();
  });

  test("a lens source is stored trimmed and shown in the verdict line; reviewer and absent show nothing", async () => {
    const { w } = await run("reviewer", { ...REQUEST_CHANGES, findings: [{ ...finding, source: " security " }, { ...finding, line: 4, source: "reviewer" }, { ...finding, line: 5 }] });
    expect(JSON.parse(w.rowOf("r1").findings as string).map((entry: { source?: string }) => entry.source)).toEqual(["security", "reviewer", undefined]);
    const file = w.writes[0]!.content;
    expect(file).toContain("- a.ts:3 [security] — wrong");
    expect(file).toContain("- a.ts:4 — wrong");
    expect(file).toContain("- a.ts:5 — wrong");
  });
});

describe("brief gaps", () => {
  test.each<[string, string | undefined, string[]]>([
    ["several items, every marker", "- a\n* b\n+ c\n1. d\n2) e", ["a", "b", "c", "d", "e"]],
    ["nested and continued lines join the item above", "- a\n  - nested\n  more\nlazy\n- b", ["a - nested more lazy", "b"]],
    ["intro text before a list is dropped", "Found these:\n\n- a", ["a"]],
    ["plain text is one item", "No fixture\r\nwas named.", ["No fixture was named."]],
    ["none in its forms", "- none\n- None.\n- `none`\n- **NONE**!\n-", []],
    ["plain none", "\n_None._\n", []],
    ["none and a dash", "None — the brief named everything.", []],
    ["none, punctuation and text", "- none - all named\n- None, all named\n- none: all named\n- **None.** All named", []],
    ["none and a separate paragraph", "- none\n\nVerify: npm test passed", []],
    ["a sentence starting with none is kept", "None of the tests were named", ["None of the tests were named"]],
    ["none inside a word or above a nested item is kept", "- none.md missing\n- none-default port\n- none\n  - a", ["none.md missing", "none-default port", "none - a"]],
    ["empty", " \n", []],
    ["undefined", undefined, []],
    ["more than 20", Array.from({ length: 25 }, (_, n) => `- g${n}`).join("\n"), Array.from({ length: 20 }, (_, n) => `g${n}`)],
  ])("%s", (_name, section, expected) => {
    expect(briefGaps(section)).toEqual(expected);
  });

  const gapsOf = (w: ReturnType<typeof world>) => w.db.prepare(`SELECT thread_id, detail FROM chief_events WHERE kind = 'brief_gap' ORDER BY rowid`).all();
  const GAPS = "Done.\n\n## Brief gaps\n- no fixture\n- build quirk\n\n## Next\n- not a gap";
  const run = async (role: ManagedRow["role"], params: ReportParams) => {
    const w = world();
    w.seed("x1", role);
    await w.intake.report("x1", params, "proj");
    return gapsOf(w);
  };

  test("a ready worker report writes one brief_gap row per gap", async () => {
    expect(await run("worker", { state: "ready", result: GAPS })).toEqual([{ thread_id: "x1", detail: "no fixture" }, { thread_id: "x1", detail: "build quirk" }]);
  });

  test("a gap over 300 characters is stored with an ellipsis, one of 300 unchanged, and a credential at the cut stays redacted", async () => {
    const fits = "a".repeat(300), secret = `${"c".repeat(280)} ghp_${"d".repeat(36)} tail`;
    const rows = await run("worker", { state: "ready", result: `## Brief gaps\n- ${fits}\n- ${"b".repeat(301)}\n- ${secret}` }) as { detail: string }[];
    expect(rows.map((row) => row.detail)).toEqual([fits, `${"b".repeat(299)}…`, `${"c".repeat(280)} [redacted] tail`]);
  });

  test.each<[string, ManagedRow["role"], ReportParams]>([
    ["none", "worker", { state: "ready", result: "Done.\n## Brief gaps\nnone" }],
    ["a missing section", "worker", { state: "ready", result: "Done." }],
    ["a blocked report", "worker", { state: "blocked", result: GAPS, blocker: "b", recommendation: "r" }],
    ["another role", "researcher", { state: "ready", result: GAPS }],
  ])("%s writes no brief_gap row", async (_name, role, params) => {
    expect(await run(role, params)).toEqual([]);
  });

  test("a failure later in the same batch rolls the rows back", async () => {
    let seenInBatch: unknown;
    const w = world({ writeAlert: () => { seenInBatch = gapsOf(w).length; throw new Error("outbox down"); } });
    w.seed("x1", "worker");
    await expect(w.intake.report("x1", { state: "ready", result: GAPS }, "proj")).rejects.toThrow("outbox down");
    expect(seenInBatch).toBe(2);
    expect(gapsOf(w)).toEqual([]);
  });
});

describe("checkPlan: every array-plan wave states dependsOn", () => {
  const W = (n: number, extra: object = {}) => ({ body: `${wave(n)}\n\n## What we're NOT doing\n- x`, ...extra });
  const missing = (errors: string[]) => errors.filter((line) => /^plan wave \d+ dependsOn is missing/.test(line));

  // Regression: an omitted dependsOn silently chains the wave after the previous one, so planners never choose parallel heads.
  test("a wave without dependsOn is refused and the line names it", () => {
    expect(missing(checkPlan([W(1, { dependsOn: [] }), W(2)])).map((line) => line.slice(0, 32))).toEqual(["plan wave 2 dependsOn is missing"]);
  });

  test("each wave without dependsOn gets its own line and no follow-on design, stackOn or shared-parent line", () => {
    // Old defaults (wave 4 on wave 3) would add three follow-ons: design wave 2 has no child, stackOn on a non-head, wave 3 with two children.
    const errors = checkPlan([W(1), W(2, { dependsOn: [], design: true }), W(3, { dependsOn: [] }), W(4, { stackOn: 1 }), W(5, { dependsOn: [3] })]);
    expect(missing(errors).map((line) => line.slice(0, 32))).toEqual(["plan wave 1 dependsOn is missing", "plan wave 4 dependsOn is missing"]);
    expect(errors).toHaveLength(2);
  });

  test("a string plan has no dependsOn and is accepted", () => {
    expect(checkPlan(`${wave(1)}\n\n## What we're NOT doing\n- x`)).toEqual([]);
  });

  test("two explicit 1-wave heads are accepted", () => {
    const waves = [W(1, { dependsOn: [] }), W(2, { dependsOn: [] })];
    expect(checkPlan(waves)).toEqual([]);
    expect(heads(waves.map((w) => ({ ...w, contracts: contractsOf(w.body) })))).toEqual([1, 2]);
  });

  const capErrors = (errors: string[]) => errors.filter((line) => line.includes("independent chain heads"));
  test("three unstacked heads pass, four are refused with one error naming the max of 3", () => {
    expect(capErrors(checkPlan([1, 2, 3].map((n) => W(n, { dependsOn: [] }))))).toEqual([]);
    const errors = capErrors(checkPlan([1, 2, 3, 4].map((n) => W(n, { dependsOn: [] }))));
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("4 independent chain heads");
    expect(errors[0]).toContain("max 3");
  });

  test("a head with stackOn never counts toward the cap", () => {
    expect(checkPlan([W(1, { dependsOn: [] }), W(2, { dependsOn: [], stackOn: 1 }), W(3, { dependsOn: [], stackOn: 1 }), W(4, { dependsOn: [] })])).toEqual([]);
  });

  test("a string plan is one head", () => {
    expect(capErrors(checkPlan(`${wave(1)}\n\n## What we're NOT doing\n- x`))).toEqual([]);
  });

  // Backward compatibility: stored plans from before this rule keep reading an omitted dependsOn as the previous wave.
  test("a stored wave list without dependsOn still chains wave n on wave n-1", () => {
    const stored = [{}, {}, {}];
    expect([1, 2, 3].map((n) => parentOf(stored, n))).toEqual([null, 1, 2]);
    expect(heads(stored)).toEqual([1]);
  });
});

describe("late report after completion", () => {
  // Fails without the terminal-state guard in reserveReport: the report would overwrite the complete row.
  test("a completion landing while a planner's plan is written leaves the thread complete and the report is refused", async () => {
    let reached!: () => void;
    const atWritePlan = new Promise<void>((resolve) => { reached = resolve; });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const w = world({
      writePlan: async () => { reached(); await gate; return [{ path: "/plans/plan-1.md" }, { path: "/plans/plan-2.md" }]; },
    });
    w.seed("p1", "planner");

    const report = w.intake.report("p1", { state: "ready", plan: PLAN, result: "Planned." }, "proj");
    await atWritePlan;
    w.store.markComplete({ status: "done", result: null, note: null, now: 1, threadId: "p1", cleanupApprovedAt: null, reviewSkipped: null });
    release();

    await expect(report).rejects.toThrow("already finished");
    expect(w.rowOf("p1")).toMatchObject({ state: "complete", report_seq: 0 });
  });
});
