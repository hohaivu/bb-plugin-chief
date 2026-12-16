import { createHash } from "node:crypto";
import { afterEach, expect, test, vi } from "vitest";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import * as sdkTesting from "@get-bb/plugin-sdk/testing";
import { MIGRATIONS } from "../src/db/migrations";
import { APPROVE, chiefReview, configurationContext, delegate, disposals, disposeAll, execFileMock, ghHead, setup, start } from "./harness";
import { provideSdk } from "./sdk";

provideSdk(sdkTesting);
vi.mock("node:child_process", async () => (await import("./execMock")).childProcessMock());
afterEach(disposeAll);

const sha = (statement: string) => createHash("sha256").update(statement).digest("hex");
const DROP = "DROP TABLE IF EXISTS chief_lessons";
const LESSON_HEADINGS = ["## Chief lessons", "## Lessons from earlier review rounds", "## Review lessons"];

// Contract (remove-lessons wave 1): the statements that created the lesson and retro tables keep the hashes bb recorded
// (bb rejects an edited one), and an install holding rows in them upgrades to head with the tables, their indexes and the
// retros_since key gone while everything else stays. Regression: an edited earlier statement, or a missing DROP/DELETE.
test("an install with lesson, retro and score rows migrates to head and drops them; earlier statements keep their hashes", () => {
  const created = (name: string) => MIGRATIONS.find((statement) => statement.startsWith(`CREATE TABLE ${name} `) || statement.startsWith(`CREATE TABLE IF NOT EXISTS ${name} `))!;
  expect(sha(created("chief_lessons"))).toBe("3d8fba7cc1e0a55c81796b19dd46335c4274131001f9cdf66619e5ecd90aa7fb");
  expect(sha(created("chief_retros"))).toBe("87d04f79ffa28125ccd56cef961417326b13d24b8c3c56b6fb7156d207add30d");
  expect(sha(created("chief_scores"))).toBe("8ac27e0fe38d918569d9ad7923a134205a777ba8fe5d9b82152d836fd6ee16e7");
});

test("upgrading removes the three tables, both lesson indexes and retros_since, twice over, and keeps the rest", () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "chief-upgrade-lessons-drop" });
  disposals.push(() => harness.lifecycle.dispose());
  const db = bb.storage.database();
  bb.storage.migrate(db, MIGRATIONS.slice(0, MIGRATIONS.indexOf(DROP)));
  db.prepare(`INSERT INTO chief_lessons (project_id, text, source_thread_id, at, role, proposal_key) VALUES ('proj_1', 't', 'thr_a', 1, 'reviewer', 'k')`).run();
  db.prepare(`INSERT INTO chief_retros (plan_thread_id, project_id, chief_thread_id, state, next_at, rubric_version, at, updated_at) VALUES ('p', 'proj_1', 'c', 'done', 1, 'v', 1, 1)`).run();
  db.prepare(`INSERT INTO chief_scores (thread_id, plan_thread_id, role, scorer, rubric_version, label, reason, at) VALUES ('thr_a', 'p', 'worker', 's', 'v', 'l', 'r', 1)`).run();
  db.prepare(`INSERT INTO plugin_meta (key, value) VALUES ('retros_since', '1')`).run();
  const metaBefore = db.prepare(`SELECT key FROM plugin_meta WHERE key != 'retros_since' ORDER BY key`).all();
  expect(metaBefore).toContainEqual({ key: "stats_since" });

  bb.storage.migrate(db, MIGRATIONS);
  const schema = () => db.prepare(`SELECT type, name FROM sqlite_master ORDER BY type, name`).all() as { type: string; name: string }[];
  const after = schema();
  bb.storage.migrate(db, MIGRATIONS);

  expect(schema()).toEqual(after);
  expect(after.filter(({ name }) => /^chief_(lessons|retros|scores)/.test(name))).toEqual([]);
  expect(after).toContainEqual({ type: "table", name: "managed_threads" });
  expect(db.prepare(`SELECT key FROM plugin_meta ORDER BY key`).all()).toEqual(metaBefore);
});

test("no lesson command, report field or prompt section remains", async () => {
  execFileMock.mockImplementation(async (file: string, args: string[]) => ({ stdout: file === "gh" && args[0] === "pr" ? ghHead("feature/x") : "" }));
  const state = await setup();
  const chief = await start(state);
  const run = state.harness.behavior.runCli;

  for (const args of [["lessons"], ["lesson", "accept", "1", "--reason", "x"]]) {
    const result = await run(args, { threadId: chief.threadId, projectId: "proj_1" });
    expect(result.exitCode, args.join(" ")).not.toBe(0);
    expect(result.stderr ?? result.stdout).toContain("Unknown command");
  }
  expect((await run(["help"], { threadId: chief.threadId, projectId: "proj_1" })).stdout).not.toMatch(/lesson/i);

  const worker = await delegate(state, chief.threadId, "Fix checkout totals", { prUrl: "https://github.com/acme/shop/pull/8", branch: "feature/x" });
  const as = (threadId: string) => ({ threadId, projectId: "proj_1" });
  await state.harness.behavior.callAgentTool("chief_report", { state: "ready", result: "Ready for review" }, as(worker.threadId));
  const review = await chiefReview(state, chief.threadId, { workerThreadId: worker.threadId });

  const reviewer = await state.harness.behavior.resolveAgentConfiguration(configurationContext(review.threadId));
  const report = reviewer.tools.find((tool) => tool.name === "chief_report")!;
  expect(Object.keys((report.inputSchema as { properties: object }).properties)).not.toContain("lesson");

  // A legacy in-flight reviewer that still sends `lesson`: the unknown key is stripped, the report commits, the alert has no lesson line.
  await state.harness.behavior.callAgentTool("chief_report", { state: "ready", result: "Reviewed", ...APPROVE, lesson: "Legacy rule." }, as(review.threadId));
  expect(state.sent.at(-1).input[0].text).not.toMatch(/lesson/i);

  for (const threadId of [chief.threadId, worker.threadId, review.threadId]) {
    const { instructions } = await state.harness.behavior.resolveAgentConfiguration(configurationContext(threadId));
    for (const heading of LESSON_HEADINGS) expect(instructions ?? "", `${threadId} ${heading}`).not.toContain(heading);
  }
});
