import { afterEach, describe, expect, test, vi } from "vitest";
import * as sdkTesting from "@get-bb/plugin-sdk/testing";
import { delegate, disposeAll, planTwoWaves, setup, start, status } from "./harness";
import { setLive } from "./flowHelpers";
import { provideSdk } from "./sdk";

provideSdk(sdkTesting);
vi.mock("node:child_process", async () => (await import("./execMock")).childProcessMock());
afterEach(disposeAll);
// With parent notifications `stuck`, BB no longer reports a managed turn that ended without chief_report; Chief's own alert does.
describe("finished-without-report alert", () => {
  type S = Awaited<ReturnType<typeof setup>>;
  const turn = async (state: S, id: string, lastAssistantText: string | null) => {
    await state.harness.behavior.emitThreadEvent("thread.active", { thread: { ...state.live.get(id)!, status: "active" } });
    await state.harness.behavior.emitThreadEvent("thread.idle", { thread: { ...state.live.get(id)!, status: "idle" }, lastAssistantText });
  };
  const noreport = (state: S, id: string) => (state.db.prepare(`SELECT dedupe_key, message FROM alert_outbox WHERE dedupe_key LIKE ? ORDER BY dedupe_key`)
    .all(`${id}:noreport:%`) as { dedupe_key: string; message: string }[]);
  const call = (state: S, tool: string, params: object, threadId: string) => state.harness.behavior.callAgentTool(tool, params, { threadId, projectId: "proj_1" });
  const roster = async (state: S, chiefId: string) => String(await call(state, "chief_roster", {}, chiefId));
  const rosterLine = async (state: S, chiefId: string, workerId: string) => (await roster(state, chiefId)).split("\n").find((l) => l.includes(`(${workerId}):`));
  const cycle = (state: S, id: string) => (state.db.prepare(`SELECT active_cycle FROM managed_threads WHERE thread_id=?`).get(id) as any).active_cycle;

  test("managed spawns carry parentNotifications stuck; a Chief spawn does not", async () => {
    const state = await setup();
    const chief = await start(state);
    await delegate(state, chief.threadId);
    expect(state.spawned[0]).not.toHaveProperty("parentNotifications");
    expect(state.spawned[1]).toMatchObject({ parentNotifications: "stuck" });
  });

  test("one alert per turn without a report, with the last text; a new turn alerts again", async () => {
    const state = await setup();
    const chief = await start(state);
    const worker = await delegate(state, chief.threadId);
    await turn(state, worker.threadId, "I stopped at step 3");
    const first = cycle(state, worker.threadId);
    await state.harness.behavior.emitThreadEvent("thread.idle", { thread: { ...state.live.get(worker.threadId)!, status: "idle" }, lastAssistantText: "again" });
    let rows = noreport(state, worker.threadId);
    expect(rows.map((r) => r.dedupe_key)).toEqual([`${worker.threadId}:noreport:${first}`]);
    expect(rows[0].message).toContain("I stopped at step 3");
    expect(rows[0].message).toContain(worker.threadId);

    await turn(state, worker.threadId, "still stuck");
    rows = noreport(state, worker.threadId);
    expect(cycle(state, worker.threadId)).toBe(first + 1);
    expect(rows.map((r) => r.dedupe_key)).toEqual([`${worker.threadId}:noreport:${first}`, `${worker.threadId}:noreport:${first + 1}`]);
  });

  test.each([
    ["ready", { state: "ready", result: "Totals fixed" }],
    ["active", { state: "active", result: "Still going" }],
  ])("a worker idle without a report stays in the roster until a %s report; reading it sends no alert", async (_name, report) => {
    const state = await setup();
    const chief = await start(state);
    const worker = await delegate(state, chief.threadId);
    await turn(state, worker.threadId, "I stopped at step 3");
    const line = await rosterLine(state, chief.threadId, worker.threadId);
    expect(line).toBeTruthy();
    expect(await rosterLine(state, chief.threadId, worker.threadId)).toBe(line);
    expect(noreport(state, worker.threadId)).toHaveLength(1);
    await call(state, "chief_report", report, worker.threadId);
    expect(await roster(state, chief.threadId)).not.toContain(line!);
  });

  test.each([
    ["ready", { state: "ready", result: "Totals fixed" }],
    ["blocked", { state: "blocked", blocker: "No API access", recommendation: "Grant it" }],
    ["active", { state: "active", result: "Waiting on the user" }],
  ])("a turn with a %s report sends no noreport alert", async (name, report) => {
    const state = await setup();
    const chief = await start(state);
    const worker = await delegate(state, chief.threadId);
    await state.harness.behavior.emitThreadEvent("thread.active", { thread: { ...state.live.get(worker.threadId)!, status: "active" } });
    await state.harness.behavior.callAgentTool("chief_report", report, { threadId: worker.threadId, projectId: "proj_1" });
    expect(state.db.prepare(`SELECT 1 FROM alert_outbox WHERE dedupe_key LIKE ?`).get(`${worker.threadId}:report:%`)).toBeTruthy();
    await state.harness.behavior.emitThreadEvent("thread.idle", { thread: { ...state.live.get(worker.threadId)!, status: "idle" }, lastAssistantText: "done" });
    expect(noreport(state, worker.threadId)).toEqual([]);
    if (name === "active") expect(await rosterLine(state, chief.threadId, worker.threadId)).toBeUndefined();
  });
});

// Contract (src/plan/planReview.ts owner, src/runtime/nextAction.ts): a plan chain (planner, its advisors, its revisions) has one Pending owner. A planner,
// advisor or revision that ends a turn without a Report is recovered on the owner row only: the whole block is compared by row and call shape, never prose.
describe("a plan chain has one Pending owner", () => {
  type S = Awaited<ReturnType<typeof setup>>;
  const call = (state: S, tool: string, params: object, threadId: string) => state.harness.behavior.callAgentTool(tool, params, { threadId, projectId: "proj_1" });
  const activeIdle = async (state: S, id: string) => {
    await state.harness.behavior.emitThreadEvent("thread.active", { thread: { ...state.live.get(id)!, status: "active" } });
    await state.harness.behavior.emitThreadEvent("thread.idle", { thread: { ...state.live.get(id)!, status: "idle" }, lastAssistantText: "stopped" });
  };
  // The whole Pending block: each line as its row's label, the tool names it calls, and each chief_plan revises target. Labels replace thread IDs.
  const pending = async (state: S, chiefId: string, labels: Record<string, string>) => String(await call(state, "chief_roster", {}, chiefId)).split("\n")
    .filter((line) => line.startsWith("- "))
    .map((line) => `${line.match(/^- (\w+)/)![1]} ${labels[line.match(/\(([^)]+)\):/)![1]] ?? "other"}: ${[...new Set(line.match(/chief_\w+/g))].sort().join(" ")}${[...line.matchAll(/revises: (thr_\w+)/g)].map((m) => ` revises=${labels[m[1]] ?? "other"}`).join("")}`);
  const planners = async (state: S) => (await status(state)).threads.filter((row) => row.role === "planner");
  const taskWithAdvisor = async (state: S, chiefId: string, verdict: "approve" | "request_changes" | null) => {
    const { planner } = await planTwoWaves(state, chiefId);
    await call(state, "chief_consult", { planThreadId: planner.threadId, title: "Plan", mission: "Review this plan" }, chiefId);
    const advisor = (await status(state)).threads.find((row) => row.role === "advisor")!;
    if (verdict) await call(state, "chief_report", { state: "ready", result: "Reviewed the plan.", verdict }, advisor.threadId);
    return { planner, advisor };
  };

  test("a task planner and its undecided advisor both idle without a Report: one line, on the advisor", async () => {
    const state = await setup();
    const chief = await start(state);
    const { planner, advisor } = await taskWithAdvisor(state, chief.threadId, null);
    await activeIdle(state, advisor.threadId);
    await activeIdle(state, planner.threadId);
    expect(await pending(state, chief.threadId, { [planner.threadId]: "planner", [advisor.threadId]: "advisor" })).toMatchInlineSnapshot(`
      [
        "advisor advisor: chief_continue chief_inspect chief_report",
      ]
    `);
  });

  test("an advisor approval: only the planner row has a line", async () => {
    const state = await setup();
    const chief = await start(state);
    const { planner, advisor } = await taskWithAdvisor(state, chief.threadId, "approve");
    expect(await pending(state, chief.threadId, { [planner.threadId]: "planner", [advisor.threadId]: "advisor" })).toMatchInlineSnapshot(`
      [
        "planner planner: chief_delegate chief_forge_init",
      ]
    `);
  });

  test("a blocked advisor: only the planner row has a line, and it revises", async () => {
    const state = await setup();
    const chief = await start(state);
    const { planner, advisor } = await taskWithAdvisor(state, chief.threadId, null);
    await call(state, "chief_report", { state: "blocked", blocker: "No repo access", recommendation: "Grant it" }, advisor.threadId);
    await activeIdle(state, planner.threadId);
    expect(await pending(state, chief.threadId, { [planner.threadId]: "planner", [advisor.threadId]: "advisor" })).toMatchInlineSnapshot(`
      [
        "planner planner: chief_plan revises=planner",
      ]
    `);
  });

  test("a task plan whose only advisor was archived without advice: one line on the planner, consulting again, not delegating", async () => {
    const state = await setup();
    const chief = await start(state);
    const { planner } = await planTwoWaves(state, chief.threadId);
    await call(state, "chief_consult", { planThreadId: planner.threadId, title: "Plan", mission: "Review this plan" }, chief.threadId);
    const advisor = (await status(state)).threads.find((row) => row.role === "advisor")!;
    await state.harness.behavior.emitThreadEvent("thread.archived", { thread: state.live.get(advisor.threadId)! });
    expect(await pending(state, chief.threadId, { [planner.threadId]: "planner", [advisor.threadId]: "advisor" })).toMatchInlineSnapshot(`
      [
        "planner planner: chief_consult",
      ]
    `);
  });
});
