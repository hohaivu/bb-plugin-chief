import { createHash } from "node:crypto";
import { afterEach, expect, test } from "vitest";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { MIGRATIONS } from "../src/db/migrations";
import { disposals, disposeAll } from "./harness";

afterEach(disposeAll);

const sha = (statement: string) => createHash("sha256").update(statement).digest("hex");
const trackerTables = (db: { prepare(sql: string): { all(): unknown[] } }) =>
  db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'tracker_%'`).all();

// Contract (remove-tracker wave 1): the inlined tracker statements keep the hashes bb recorded, and an install that has
// tracker tables with rows migrates to head with both tables gone. Regression: an edited statement (bb refuses the upgrade)
// or a missing DROP that leaves the tables behind.
test("an install with tracker tables migrates cleanly and drops them; the inlined statements keep their hashes", () => {
  const units = MIGRATIONS.findIndex((statement) => statement.startsWith("CREATE TABLE IF NOT EXISTS tracker_units"));
  expect(sha(MIGRATIONS[units]!)).toBe("bcaadc41b02b5802e95f24cd37140cef86a729e34c24260f74a35727f5c32f74");
  expect(sha(MIGRATIONS[units + 1]!)).toBe("52a211766b13e2aa8f2a59e03630a7b7e75548652029e4f81af0e79a96c070cf");

  const { bb, harness } = createFakePluginHost({ pluginId: "chief-upgrade-tracker-drop" });
  disposals.push(() => harness.lifecycle.dispose());
  const db = bb.storage.database();
  bb.storage.migrate(db, MIGRATIONS.slice(0, MIGRATIONS.indexOf("DROP TABLE IF EXISTS tracker_receipts")));
  db.prepare(`INSERT INTO tracker_units (root_thread_id, project_id, tracker_project, title, description, marker, created_at) VALUES ('t', 'p', 'P', 'x', 'd', 'm', 1)`).run();
  db.prepare(`INSERT INTO tracker_receipts (root_thread_id, kind, ref, created_at) VALUES ('t', 'file', 'f', 1)`).run();

  bb.storage.migrate(db, MIGRATIONS);
  bb.storage.migrate(db, MIGRATIONS);
  expect(trackerTables(db)).toEqual([]);
});
