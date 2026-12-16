import { afterEach, expect, test } from "vitest";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { MIGRATIONS } from "../src/db/migrations";
import { disposals, disposeAll } from "./harness";

afterEach(disposeAll);

// Contract (plan wave 3 migration): an upgraded database renames every architect row to researcher, moves a planner's architect_mode
// to plan_mode, keeps every other row and column value, keeps research-helper picks, refuses a new architect row, and keeps the
// managed_threads indexes and rev triggers. Regression: a rebuild that loses a value, a CHECK still accepting architect, or lost triggers.
test("the researcher migration renames architect rows, moves architect_mode to plan_mode and keeps everything else", () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "chief-upgrade-researcher-rename" });
  disposals.push(() => harness.lifecycle.dispose());
  const db = bb.storage.database();
  bb.storage.migrate(db, MIGRATIONS.slice(0, MIGRATIONS.findIndex((statement) => statement.includes("CREATE TABLE managed_threads_v6"))));
  db.prepare(`INSERT INTO managed_threads (thread_id, role, project_id, chief_thread_id, title, state, result, created_at, updated_at, research_thread_id, waiting_on_user, architect_mode, plan_simplify_wave)
    VALUES ('thr_a', 'architect', 'proj_1', 'thr_chief', 'Architect · x', 'ready', 'Answer', 1, 2, NULL, 0, 'epic', NULL),
           ('thr_p', 'planner', 'proj_1', 'thr_chief', 'Epic · y', 'active', NULL, 3, 4, 'thr_p', 1, 'epic', 3),
           ('thr_q', 'planner', 'proj_1', 'thr_chief', 'Plan · z', 'active', NULL, 7, 8, NULL, 0, NULL, NULL),
           ('thr_w', 'worker', 'proj_1', 'thr_chief', 'Fix', 'active', NULL, 5, 6, NULL, 0, NULL, NULL)`).run();
  const models = db.prepare(`INSERT INTO chief_models (host_id, role, provider_id, model, reasoning_level, updated_at) VALUES (?, ?, 'codex', 'm', 'high', 1)`);
  models.run("host_1", "architect");
  models.run("host_1", "research-helper");
  db.prepare(`INSERT INTO chief_events (event_id, at, role, kind) VALUES ('e1', 1, 'architect', 'report')`).run();
  db.prepare(`INSERT INTO chief_scores (thread_id, plan_thread_id, role, scorer, rubric_version, label, reason, at) VALUES ('thr_a', 'p', 'architect', 's', 'v', 'l', 'r', 1)`).run();
  db.prepare(`INSERT INTO chief_lessons (project_id, text, source_thread_id, at, role) VALUES ('proj_1', 't', 'thr_a', 1, 'architect')`).run();
  db.prepare(`INSERT INTO chief_research_calls (caller_thread_id, role) VALUES ('thr_chief', 'architect')`).run();
  const columnsOf = () => (db.prepare(`PRAGMA table_info(managed_threads)`).all() as { name: string }[]).map((column) => column.name);
  const oldColumns = columnsOf();
  // A pre-research planner with no binding is marked unbound (''); the update bumps its rev, so rev is compared apart.
  const before = (db.prepare(`SELECT * FROM managed_threads ORDER BY thread_id`).all() as Record<string, unknown>[]).map(({ architect_mode, rev: _rev, ...row }) => ({
    ...row, role: row.role === "architect" ? "researcher" : row.role, plan_mode: row.role === "planner" ? architect_mode : null,
    research_thread_id: row.role === "planner" && row.research_thread_id === null ? "" : row.research_thread_id,
  }));

  bb.storage.migrate(db, MIGRATIONS.slice(0, MIGRATIONS.findIndex((statement) => statement.includes("DROP TABLE IF EXISTS chief_lessons"))));

  expect([...columnsOf()].sort()).toEqual(oldColumns.map((name) => name === "architect_mode" ? "plan_mode" : name).sort());
  expect((db.prepare(`SELECT * FROM managed_threads ORDER BY thread_id`).all() as Record<string, unknown>[]).map(({ rev: _rev, ...row }) => row)).toEqual(before);
  expect(db.prepare(`SELECT role FROM chief_models ORDER BY role`).all()).toEqual([{ role: "research-helper" }, { role: "researcher" }]);
  for (const table of ["chief_events", "chief_scores", "chief_lessons", "chief_research_calls"]) {
    expect(db.prepare(`SELECT role FROM ${table}`).all(), table).toEqual([{ role: "researcher" }]);
  }
  expect(() => db.prepare(`INSERT INTO managed_threads (thread_id, role, project_id, chief_thread_id, title, state, created_at, updated_at) VALUES ('thr_n', 'architect', 'p', 'c', 't', 'active', 1, 1)`).run()).toThrow();
  expect(() => models.run("host_2", "architect")).toThrow();
  const names = (type: string) => (db.prepare(`SELECT name FROM sqlite_master WHERE type=? AND tbl_name='managed_threads' ORDER BY name`).all(type) as { name: string }[]).map((row) => row.name);
  expect(names("index")).toEqual(expect.arrayContaining(["managed_threads_chief", "managed_threads_rev"]));
  expect(names("trigger")).toEqual(["managed_threads_rev_insert", "managed_threads_rev_update"]);
  // The rev triggers still bump rev on insert and update.
  const rev = (id: string) => (db.prepare(`SELECT rev FROM managed_threads WHERE thread_id=?`).get(id) as { rev: number }).rev;
  const high = Math.max(...(db.prepare(`SELECT rev FROM managed_threads`).all() as { rev: number }[]).map((row) => row.rev));
  db.prepare(`INSERT INTO managed_threads (thread_id, role, project_id, chief_thread_id, title, state, created_at, updated_at) VALUES ('thr_r', 'researcher', 'p', 'c', 't', 'active', 1, 1)`).run();
  expect(rev("thr_r")).toBeGreaterThan(high);
  db.prepare(`UPDATE managed_threads SET state='ready' WHERE thread_id='thr_w'`).run();
  expect(rev("thr_w")).toBeGreaterThan(rev("thr_r"));
});
