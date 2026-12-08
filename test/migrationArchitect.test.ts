import { afterEach, expect, test } from "vitest";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { MIGRATIONS } from "../src/db/migrations";
import { disposals, disposeAll } from "./harness";

afterEach(disposeAll);

// Contract (plan wave 1 migration): an upgraded database renames every researcher row to architect, drops plan_epic and
// research_design, keeps every other column and row, keeps research-helper picks, refuses a new researcher row and keeps
// the managed_threads_chief index. Regression: a rebuild that loses a column value or row, or a CHECK still accepting researcher.
test("the architect migration renames researcher rows, drops the two columns and keeps everything else", () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "chief-upgrade-architect-rename" });
  disposals.push(() => harness.lifecycle.dispose());
  const db = bb.storage.database();
  bb.storage.migrate(db, MIGRATIONS.slice(0, MIGRATIONS.findIndex((statement) => statement.includes("CREATE TABLE managed_threads_v5"))));
  db.prepare(`INSERT INTO managed_threads (thread_id, role, project_id, chief_thread_id, title, state, result, created_at, updated_at, plan_epic, research_design, research_thread_id, waiting_on_user)
    VALUES ('thr_r', 'researcher', 'proj_1', 'thr_chief', 'Design · x', 'ready', 'Design: /d.md', 1, 2, 1, 1, 'thr_x', 1),
           ('thr_w', 'worker', 'proj_1', 'thr_chief', 'Fix', 'active', NULL, 3, 4, NULL, NULL, NULL, 0)`).run();
  const models = db.prepare(`INSERT INTO chief_models (host_id, role, provider_id, model, reasoning_level, updated_at) VALUES (?, ?, 'codex', 'm', 'high', 1)`);
  models.run("host_1", "researcher");
  models.run("host_1", "research-helper");
  db.prepare(`INSERT INTO chief_events (event_id, at, role, kind) VALUES ('e1', 1, 'researcher', 'report')`).run();
  db.prepare(`INSERT INTO chief_scores (thread_id, plan_thread_id, role, scorer, rubric_version, label, reason, at) VALUES ('thr_r', 'p', 'researcher', 's', 'v', 'l', 'r', 1)`).run();
  db.prepare(`INSERT INTO chief_lessons (project_id, text, source_thread_id, at, role) VALUES ('proj_1', 't', 'thr_r', 1, 'researcher')`).run();
  db.prepare(`INSERT INTO chief_research_calls (caller_thread_id, role) VALUES ('thr_chief', 'researcher')`).run();
  const columnsOf = () => (db.prepare(`PRAGMA table_info(managed_threads)`).all() as { name: string }[]).map((column) => column.name);
  const kept = columnsOf().filter((name) => name !== "plan_epic" && name !== "research_design");
  const rows = () => db.prepare(`SELECT ${kept.join(", ")} FROM managed_threads ORDER BY thread_id`).all() as Record<string, unknown>[];
  const before = rows().map((row) => ({ ...row, role: row.role === "researcher" ? "architect" : row.role }));

  bb.storage.migrate(db, MIGRATIONS.slice(0, MIGRATIONS.findIndex((statement) => statement.includes("CREATE TABLE managed_threads_v6"))));

  expect(columnsOf()).toEqual([...kept, "architect_mode", "plan_simplify_wave", "rev"]); // architect_mode, plan_simplify_wave, rev: later migrations
  expect(rows()).toEqual(before);
  expect(db.prepare(`SELECT role FROM chief_models ORDER BY role`).all()).toEqual([{ role: "architect" }, { role: "research-helper" }]);
  for (const table of ["chief_events", "chief_scores", "chief_lessons", "chief_research_calls"]) {
    expect(db.prepare(`SELECT role FROM ${table}`).all(), table).toEqual([{ role: "architect" }]);
  }
  expect(() => db.prepare(`INSERT INTO managed_threads (thread_id, role, project_id, chief_thread_id, title, state, created_at, updated_at) VALUES ('thr_n', 'researcher', 'p', 'c', 't', 'active', 1, 1)`).run()).toThrow();
  expect(() => models.run("host_2", "researcher")).toThrow();
  expect(db.prepare(`SELECT name FROM sqlite_master WHERE type='index' AND name='managed_threads_chief'`).get()).toEqual({ name: "managed_threads_chief" });
});
