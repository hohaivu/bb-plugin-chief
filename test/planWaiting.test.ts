import { afterEach, describe, expect, test, vi } from "vitest";
import * as sdkTesting from "@get-bb/plugin-sdk/testing";
import { delegate, disposeAll, setup, start, status } from "./harness";
import { provideSdk } from "./sdk";

provideSdk(sdkTesting);
vi.mock("node:child_process", async () => (await import("./execMock")).childProcessMock());
afterEach(disposeAll);

// A planner's waiting marker: the supervision it mutes, its escalate route and its reset.
describe("planner waiting on the user", () => {
  type State = Awaited<ReturnType<typeof setup>>;
  const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
  const alertsTo = (state: State, chief: string) => state.sent.filter((message) => message.threadId === chief).map((message) => message.input[0].text as string);
  const row = (state: State, id: string) => state.db.prepare("SELECT state, waiting_on_user, report_seq, last_report_state FROM managed_threads WHERE thread_id=?").get(id) as { state: string; waiting_on_user: number; report_seq: number; last_report_state: string | null };
  const failureKinds = (state: State, id: string) => (state.db.prepare("SELECT kind FROM chief_failure_events WHERE source_thread_id=? ORDER BY kind").all(id) as { kind: string }[]).map((entry) => entry.kind);

  async function chiefWith(state: State) {
    const chief = await start(state);
    const opts = { threadId: chief.threadId, projectId: "proj_1" };
    await state.harness.behavior.callAgentTool("chief_plan", { title: "Add CSV export", mission: "Plan it" }, opts);
    const planner = (await status(state)).threads.find((thread: { role: string; threadId: string }) => thread.role === "planner")!.threadId;
    return { chief: chief.threadId, opts, planner, as: { threadId: planner, projectId: "proj_1" } };
  }
  const report = (state: State, who: { threadId: string; projectId: string }, params: Record<string, unknown>) => state.harness.behavior.callAgentTool("chief_report", params, who);
  const WAITING = { state: "active", waitingOnUser: true, result: "Planning: waiting on the user." };
  const blocked = (blocker: string, extra: Record<string, unknown> = {}) => ({ state: "blocked", blocker, recommendation: "Ask the user in the planner thread.", ...extra });

  // Contract: waitingOnUser is refused for other roles and for states other than active and blocked.
  // Regression: the marker accepted from a worker mutes its stall supervision.
  test.each([
    ["a worker", "worker", { ...WAITING }],
    ["a researcher", "researcher", { ...WAITING }],
    ["a planner reporting ready", "planner", { state: "ready", waitingOnUser: true, result: "Helpers: 0" }],
    ["a planner reporting idle", "planner", { state: "idle", waitingOnUser: true }],
  ])("%s cannot set waitingOnUser", async (_name, who, params) => {
    const state = await setup();
    const ctx = await chiefWith(state);
    const other = async () => {
      if (who === "worker") return (await delegate(state, ctx.chief)).threadId;
      await state.harness.behavior.callAgentTool("chief_research", { question: "Who calls this?" }, ctx.opts);
      return (await status(state)).threads.find((thread: { role: string }) => thread.role === "researcher")!.threadId as string;
    };
    const target = who === "planner" ? ctx.as : { threadId: await other(), projectId: "proj_1" };
    const before = row(state, target.threadId);
    await expect(report(state, target, params)).rejects.toThrow(/waitingOnUser/);
    expect(row(state, target.threadId)).toEqual(before);
    expect(before.waiting_on_user).toBe(0);
  });

  describe("blocked-route precedence", () => {
    // Contract: `blocked`, waiting → the Next line routes the round through chief_escalate and facts.md, in the report alert and in chief_roster Pending.
    // Regression: the generic "Blocked: <clipped blocker> — decide or escalate" line for a waiting planner, which hides the round behind the alert's clip.
    test("a waiting blocked planner gets the escalate route in the alert and in the roster Pending, and a 4,000-character round is not carried by the clipped blocker", async () => {
      const state = await setup();
      const ctx = await chiefWith(state);
      const round = `Planner questions (round 1): /tmp/facts.md\n${"Which database should hold the sessions? ".repeat(100).slice(0, 3_900)}ROUND-TAIL-MARKER`;
      expect(round.length).toBeGreaterThan(3_900);
      await report(state, ctx.as, blocked(round, { waitingOnUser: true }));
      await settle();
      const alert = alertsTo(state, ctx.chief).at(-1)!;
      expect(alert).toContain(`chief_escalate (threadId ${ctx.planner}`);
      expect(alert).toContain("facts.md");
      expect(alert).not.toContain("ROUND-TAIL-MARKER");
      const roster = String(await state.harness.behavior.callAgentTool("chief_roster", {}, ctx.opts));
      const pending = roster.slice(roster.indexOf("Pending:"));
      expect(pending).toContain(`chief_escalate (threadId ${ctx.planner}`);
    });

    // Contract: a blocked planner without waiting_on_user keeps the generic Next lines. Regression: the escalate route applied to every blocked planner.
    test("a planner blocked without the flag keeps the generic Blocked line", async () => {
      const state = await setup();
      const ctx = await chiefWith(state);
      await report(state, ctx.as, blocked("The repository has no tests to read."));
      await settle();
      const alert = alertsTo(state, ctx.chief).at(-1)!;
      expect(alert).toContain("The repository has no tests to read.");
      expect(alert).not.toContain("chief_escalate (threadId");
    });
  });

  describe("stall supervision", () => {
    const THRESHOLD_MS = 60_000;
    const sessionFor = async () => {
      const state = await setup();
      await state.harness.behavior.setSettings({ stallMinutes: "1" });
      const ctx = await chiefWith(state);
      const t0 = 1_000_000;
      const nowSpy = vi.spyOn(Date, "now").mockReturnValue(t0);
      const goActive = async () => {
        state.live.set(ctx.planner, { ...state.live.get(ctx.planner)!, status: "active" });
        await state.harness.behavior.emitThreadEvent("thread.active", { thread: state.live.get(ctx.planner)! });
      };
      const named = () => alertsTo(state, ctx.chief).filter((text) => text.includes(ctx.planner));
      return { state, ctx, t0, nowSpy, goActive, named };
    };

    // Contract: a waiting active planner gets no stall alert, no hard stall alert and no recorded failure; a later
    // active report without the flag returns it to stall supervision. Regression: the marker never cleared by a later report, or the loop never skipping it.
    test("a waiting planner is muted for the stall loop until an active report without the flag", async () => {
      const { state, ctx, t0, nowSpy, goActive, named } = await sessionFor();
      try {
        await goActive();
        await report(state, ctx.as, WAITING);
        const quiet = named().length;
        nowSpy.mockReturnValue(t0 + 3 * THRESHOLD_MS);
        await state.supervisorCycle();
        expect(named()).toHaveLength(quiet);
        expect(failureKinds(state, ctx.planner)).toEqual([]);

        await report(state, ctx.as, { state: "active", result: "Planning resumed." });
        expect(row(state, ctx.planner)).toMatchObject({ state: "active", waiting_on_user: 0 });
        await goActive();
        const beforeStall = named().length;
        nowSpy.mockReturnValue(t0 + 3 * THRESHOLD_MS + THRESHOLD_MS + 1_000);
        await state.supervisorCycle();
        // The thread has been active since t0, so the first alert after the unmute is already the hard one.
        expect(named()).toHaveLength(beforeStall + 1);
        expect(failureKinds(state, ctx.planner)).toEqual(["hard_stall"]);
      } finally {
        nowSpy.mockRestore();
      }
    });

    // Contract: a `failed` live state stores 0. Regression: a failed waiting planner keeping the marker, so a restart is never supervised.
    test("a failed live sync clears the waiting marker", async () => {
      const { state, ctx, goActive } = await sessionFor();
      try {
        await goActive();
        await report(state, ctx.as, WAITING);
        expect(row(state, ctx.planner).waiting_on_user).toBe(1);
        // The supervisor's reconcile syncs a live thread whose status is "error" to the failed state.
        state.live.set(ctx.planner, { ...state.live.get(ctx.planner)!, status: "error" });
        await state.supervisorCycle();
        expect(row(state, ctx.planner).state).toBe("failed");
        expect(row(state, ctx.planner).waiting_on_user).toBe(0);
      } finally {
        vi.restoreAllMocks();
      }
    });
  });
});
