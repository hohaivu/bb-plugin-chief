import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import * as sdkTesting from "@get-bb/plugin-sdk/testing";
import { delegate, disposeAll, setup } from "./harness";
import { dailyWorld, jsonl, localDay, putFile, restoreEnv } from "./dailyFixture";
import { provideSdk } from "./sdk";

provideSdk(sdkTesting);
vi.mock("node:child_process", async () => (await import("./execMock")).childProcessMock());
afterEach(async () => { restoreEnv(); await disposeAll(); });

// Contracts (docs/specs/observability.md, "Daily report"): one file and one self-alert per local date, no Chief means no report,
// the ledger keeps 90 days, one adapter's failure never touches another section,
// and the report stays within 60,000 characters on whole items.
const DAY = 86_400_000;
type State = Awaited<ReturnType<typeof setup>>;
const event = (state: State, id: string, at: number) => state.db.prepare(`INSERT INTO chief_events (event_id, at, kind) VALUES (?, ?, 'stall')`).run(id, at);
const ledger = (state: State) => (state.db.prepare(`SELECT event_id FROM chief_events WHERE event_id LIKE 'old-%' OR event_id LIKE 'new-%' ORDER BY event_id`).all() as { event_id: string }[]).map((row) => row.event_id);

describe("daily report job", () => {
  test("writes one dated file, alerts Chief once as itself, and a second run the same day changes nothing", async () => {
    const state = await setup();
    const world = await dailyWorld(state);
    const first = await world.run();
    expect(first.path).toMatch(new RegExp(`reports/daily-${localDay()}\\.md$`));
    expect(first.alerts).toHaveLength(1);
    expect(first.alerts[0]!.dedupe_key).toBe(`${world.chief}:daily:${localDay()}`);
    expect(await readFile(first.path!, "utf8")).toMatch(new RegExp(`^# Daily Chief report ${localDay()}\n`));
    const alert = state.sent.filter((send) => String(send.text ?? send.message ?? JSON.stringify(send)).includes("Daily Chief report"));
    expect(alert).toHaveLength(1);
    expect(alert[0]).not.toHaveProperty("senderThreadId");

    const second = await world.run();
    expect(second.alerts).toEqual(first.alerts);
    expect(second.path).toBe(first.path);
    expect(state.sent.filter((send) => JSON.stringify(send).includes("Daily Chief report"))).toHaveLength(1);
  });

  test.each([["with a Chief", true], ["with no Chief", false]])("the ledger keeps 90 days, %s", async (_name, withChief) => {
    const state = await setup();
    const world = withChief ? await dailyWorld(state) : null;
    event(state, "old-1", Date.now() - 91 * DAY);
    event(state, "new-1", Date.now() - 89 * DAY);
    const outcome = world ? await world.run() : (await state.harness.behavior.runSchedule("daily-report"), { alerts: state.db.prepare(`SELECT 1 FROM alert_outbox WHERE dedupe_key LIKE '%:daily:%'`).all() });
    expect(ledger(state)).toEqual(["new-1"]);
    expect(outcome.alerts).toHaveLength(withChief ? 1 : 0);
  });

  test("the prune drops delivered alerts and posted comments past 90 days, never undelivered or unposted ones", async () => {
    const state = await setup();
    const old = Date.now() - 91 * DAY;
    const alert = state.db.prepare(`INSERT INTO alert_outbox (dedupe_key, target_thread_id, source_thread_id, message, delivered_at, created_at) VALUES (?, 't', 's', 'm', ?, ?)`);
    alert.run("old-delivered", old, old); alert.run("new-delivered", Date.now(), old); alert.run("old-pending", null, old);
    const comment = state.db.prepare(`INSERT INTO forge_comments (dedupe_key, project_id, thread_id, target, body, posted_at, created_at) VALUES (?, 'p', 't', '1', 'b', ?, ?)`);
    comment.run("old-posted", old, old); comment.run("new-posted", Date.now(), old); comment.run("old-unposted", null, old);
    await state.harness.behavior.runSchedule("daily-report");
    const keys = (table: string) => (state.db.prepare(`SELECT dedupe_key FROM ${table} WHERE dedupe_key LIKE 'old-%' OR dedupe_key LIKE 'new-%' ORDER BY dedupe_key`).all() as { dedupe_key: string }[]).map((row) => row.dedupe_key);
    expect(keys("alert_outbox")).toEqual(["new-delivered", "old-pending"]);
    expect(keys("forge_comments")).toEqual(["new-posted", "old-unposted"]);
  });

  test("the scorecard counts request_changes per thread from old rows (round=N) and new rows (no detail) alike", async () => {
    const state = await setup();
    const world = await dailyWorld(state);
    const row = (id: string, thread: string | null, kind: string, at: number, detail: string | null) =>
      state.db.prepare(`INSERT INTO chief_events (event_id, at, thread_id, kind, detail) VALUES (?, ?, ?, ?, ?)`).run(id, at, thread, kind, detail);
    const hour = Date.now() - 3_600_000;
    row("rc-1", "thr_a", "request_changes", hour, "round=1"); // written before the gate
    row("rc-2", "thr_a", "request_changes", hour + 1, null); // written by the gate
    row("rc-3", "thr_a", "request_changes", hour + 2, null);
    row("rc-4", "thr_b", "request_changes", hour + 3, "round=2");
    row("rc-5", "thr_c", "request_changes", hour + 4, null);
    row("rc-6", "thr_c", "request_changes", Date.now() - 30 * 3_600_000, null); // previous window
    row("rc-7", null, "request_changes", hour + 5, null); // no thread: counted in no thread
    const report = await readFile((await world.run()).path!, "utf8");
    expect(report).toMatch(/\| request_changes \| 6 \| 1 \|/);
    expect(report).toMatch(/\| threads with ≥ 2 request_changes \| 1 \| 0 \|/);
    expect(report).toMatch(/\| most request_changes on one thread \| 3 \| 1 \|/);
  });

  // Regression: a newer review_lenses row (activity, not a failure) took one of the 200 detail slots and pushed the oldest failure out.
  test("review_lenses and brief_gap rows take no failure slot but still count in the scorecard", async () => {
    const state = await setup();
    const world = await dailyWorld(state);
    const hour = Date.now() - 3_600_000;
    const insert = state.db.prepare(`INSERT INTO chief_events (event_id, at, thread_id, kind, detail) VALUES (?, ?, ?, ?, ?)`);
    for (let i = 0; i < 200; i++) insert.run(`st-${i}`, hour + i, `thr_f${i}`, "stall", `stall ${i}`);
    insert.run("rl-1", hour + 500, "thr_r", "review_lenses", '{"helper":[],"reviewer":[]}');
    insert.run("bg-1", hour + 501, "thr_r", "brief_gap", "no fixture named");
    const report = await readFile((await world.run()).path!, "utf8");
    expect(report).toContain("200× stall");
    expect(report).toMatch(/\| review_lenses \| 1 \| 0 \|/);
    expect(report).toMatch(/\| brief_gap \| 1 \| 0 \|/);
  });

  test("a tests_skipped row from before the gate stays readable in the scorecard", async () => {
    const state = await setup();
    const world = await dailyWorld(state);
    state.db.prepare(`INSERT INTO chief_events (event_id, at, thread_id, kind, detail) VALUES ('ts-1', ?, 'thr_a', 'tests_skipped', 'no tests needed')`).run(Date.now() - 3_600_000);
    expect(await readFile((await world.run()).path!, "utf8")).toMatch(/\| tests_skipped \| 1 \| 0 \|/);
  });

  test("one adapter failing makes only its sections error; the report is still written", async () => {
    const state = await setup();
    const world = await dailyWorld(state);
    state.harness.sdk.stub("hosts.get", async () => { throw new Error("host gone"); });
    world.identify(world.chief, "provider-1"); // pi then needs the data dir to look for the file
    const { path } = await world.run();
    const report = await readFile(path!, "utf8");
    expect(report).toMatch(/\| bbLogs \| error \| 0 \| .*host gone/);
    expect(report).toMatch(/\| pi \| error \| 0 \|/);
    expect(report).toMatch(/\| chiefEvents \| ok \|/);
  });
});

describe("daily report: brief gaps", () => {
  const section = (report: string, title: string) => report.split(`## ${title}\n`)[1]!.split("\n## ")[0]!.trim().split("\n");
  const alertLines = (alerts: { message: string }[]) => alerts[0]!.message.split("\n").length;

  test("lists each gap once per thread, newest first, with the thread's title, scrubbed, and never as a failure", async () => {
    const state = await setup();
    const world = await dailyWorld(state);
    const { threadId } = await delegate(state, world.chief, "Fix token=hunter2 login");
    const hour = Date.now() - 3_600_000;
    const gap = (id: string, at: number, thread: string, detail: string) =>
      state.db.prepare(`INSERT INTO chief_events (event_id, at, thread_id, kind, detail) VALUES (?, ?, ?, 'brief_gap', ?)`).run(id, at, thread, detail);
    gap("g-0", hour - DAY, threadId, "outside the window");
    gap("g-1", hour, threadId, "no fixture named");
    gap("g-2", hour + 1, "thr_gone", "build needs password=hunter3");
    gap("g-3", hour + 2, threadId, "no fixture named");
    const { path, alerts } = await world.run();
    const report = await readFile(path!, "utf8");
    expect(section(report, "Brief gaps")).toEqual([
      `- “Fix token=[redacted] login” (${threadId}): no fixture named`,
      "- thr_gone: build needs password=[redacted]",
    ]);
    expect(section(report, "Recurring patterns").join("\n")).not.toContain("brief_gap");
    expect(section(report, "Threads with failures").join("\n")).not.toContain("brief_gap");
    expect(alerts[0]!.message.split("\n").filter((line) => /^2 /.test(line))).toHaveLength(1);
    expect(alertLines(alerts)).toBe(6); // label, path, counts, gaps, triage, marker
  });

  test("with no gaps the section is empty and the alert has no gap line", async () => {
    const state = await setup();
    const world = await dailyWorld(state);
    const { path, alerts } = await world.run();
    expect(section(await readFile(path!, "utf8"), "Brief gaps")).toEqual(["None."]);
    expect(alertLines(alerts)).toBe(5);
  });
});

describe("daily report: size", () => {
  test("a report over 60,000 characters drops whole items from its longest section and says how many", async () => {
    const state = await setup();
    const world = await dailyWorld(state);
    // Letters, not digits, tell the lines apart: the adapter groups by normalized text.
    const word = (n: number) => String.fromCharCode(97 + Math.floor(n / 26), 97 + (n % 26));
    const ts = new Date(Date.now() - 3_600_000).toISOString(); // fixed, well inside the window
    const lines = Array.from({ length: 200 }, (_, n) => `Failure${word(n)} ${"x".repeat(280)}`);
    await putFile(join(world.dataDir, "logs", "cli-errors.jsonl"), jsonl(...lines.map((message) => ({ ts, message }))));
    const report = await readFile((await world.run()).path!, "utf8");
    expect(report.length).toBeLessThanOrEqual(60_000);
    expect(report).toMatch(/…\d+ more cut to fit 60000 characters/);
    const items = report.split("\n").filter((line) => /^- .*Failure[a-z]{2} /.test(line));
    const cut = Number(/…(\d+) more cut/.exec(report)![1]);
    expect(items.length).toBeGreaterThan(0);
    expect(cut).toBeGreaterThan(0);
    expect(items.length + cut).toBe(200);
    // Each kept item carries its whole fixture line, never one cut by the size limit.
    for (const item of items) expect(lines.some((line) => item.includes(line))).toBe(true);
  });
});

describe("daily report: retired sections", () => {
  test("has no Lessons or retired retro section, and the daily alert counts no proposed lessons", async () => {
    const state = await setup();
    const world = await dailyWorld(state);
    const { alerts, path } = await world.run();
    const report = await readFile(path!, "utf8");
    expect(report).not.toContain("pass rate");
    for (const title of ["Lessons", "Score trend", "Calibration", "Communication", "Failed threads"]) expect(report).not.toMatch(new RegExp(`^## ${title}`, "m"));
    expect(alerts[0]!.message).not.toContain("proposed lessons");
  });
});
