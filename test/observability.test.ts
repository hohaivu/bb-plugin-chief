import { afterEach, describe, expect, test, vi } from "vitest";
import * as sdkTesting from "@get-bb/plugin-sdk/testing";
import { provideSdk } from "./sdk";
import { CLOSE_OUT, PLAN_FIXTURE, REQUEST_CHANGES, APPROVE, completeWorker, delegate, disposeAll, execFileMock, setup, start, status, wave } from "./harness";
import { plan, report, tool, type State } from "./flowHelpers";
import { forgeAnswers, forged, startGate } from "./gateForge";
import { skipSpecs, specPlan } from "./specWriterHelpers";
import { createToolRegistry } from "../src/tools/register";
import { COORDINATOR_REFUSED, coordinatorRefusal } from "../src/runtime/prompts";
import type { Ctx } from "../src/runtime/context";

provideSdk(sdkTesting);
vi.mock("node:child_process", async () => (await import("./execMock")).childProcessMock());
afterEach(disposeAll);

const events = (state: State, kind?: string) =>
  state.db.prepare(`SELECT kind, thread_id, role, plan_thread_id, plan_wave, detail, event_id FROM chief_events ${kind ? "WHERE kind=?" : ""} ORDER BY id`).all(...(kind ? [kind] : [])) as
    { kind: string; thread_id: string | null; role: string | null; plan_thread_id: string | null; plan_wave: number | null; detail: string | null; event_id: string }[];
const failWith = async (state: State, threadId: string, detail: string) => {
  await state.harness.behavior.emitThreadEvent("thread.active", { thread: state.live.get(threadId)! });
  state.seedEvents(threadId, [{ type: "provider/error", createdAt: Date.now(), data: { message: "Provider error", detail } }]);
  await state.harness.behavior.emitThreadEvent("thread.failed", { thread: state.live.get(threadId)!, error: null });
};

describe("event ledger: one row at each detection point", () => {
  test("a failed tool call ledgers the tool and the first message line, and the caller still gets the tool's own error", async () => {
    const state = await setup();
    const chief = await start(state);
    await expect(tool(state, "chief_inspect", { threadId: "thr_nope" }, chief.threadId)).rejects.toThrow("No managed thread thr_nope for this Chief");
    expect(events(state, "tool_error")).toEqual([expect.objectContaining({ thread_id: chief.threadId, role: "chief", detail: "chief_inspect: No managed thread thr_nope for this Chief." })]);
  });

  test("a dead ledger never replaces the tool's error", async () => {
    const state = await setup();
    const chief = await start(state);
    state.db.exec("DROP TABLE chief_events");
    await expect(tool(state, "chief_inspect", { threadId: "thr_nope" }, chief.threadId)).rejects.toThrow("No managed thread thr_nope for this Chief");
  });

  test("a successful tool call returns the tool's own result and writes no tool_error row", async () => {
    const state = await setup();
    const chief = await start(state);
    await delegate(state, chief.threadId, "Fix checkout totals");
    expect(await tool(state, "chief_roster", {}, chief.threadId)).toContain("Fix checkout totals");
    expect(events(state, "tool_error")).toEqual([]);
  });

  test("a stall and a hard stall each write one row for the thread and cycle, however many ticks see them", async () => {
    const state = await setup();
    await state.harness.behavior.setSettings({ stallMinutes: "1" });
    const chief = await start(state);
    const worker = await delegate(state, chief.threadId);
    const t0 = 1_000_000;
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(t0);
    try {
      state.live.set(worker.threadId, { ...state.live.get(worker.threadId)!, status: "active" });
      await state.harness.behavior.emitThreadEvent("thread.active", { thread: state.live.get(worker.threadId)! });
      nowSpy.mockReturnValue(t0 + 61_000);
      await state.supervisorCycle();
      await state.supervisorCycle();
      expect(events(state).filter((row) => row.kind === "stall" || row.kind === "hard_stall").map((row) => row.kind)).toEqual(["stall"]);
      nowSpy.mockReturnValue(t0 + 121_000);
      await state.supervisorCycle();
      await state.supervisorCycle();
    } finally { nowSpy.mockRestore(); }
    expect(events(state).filter((row) => row.kind === "stall" || row.kind === "hard_stall").map((row) => [row.kind, row.thread_id, row.role])).toEqual([["stall", worker.threadId, "worker"], ["hard_stall", worker.threadId, "worker"]]);
  });

  test("a transient provider failure writes one provider_transient row per thread and cycle", async () => {
    const state = await setup();
    const chief = await start(state);
    const worker = await delegate(state, chief.threadId);
    await failWith(state, worker.threadId, "Connection error.");
    await state.harness.behavior.emitThreadEvent("thread.failed", { thread: state.live.get(worker.threadId)!, error: null });
    expect(events(state, "provider_transient")).toEqual([expect.objectContaining({ thread_id: worker.threadId, detail: "connection" })]);
    expect(events(state, "thread_failed")).toEqual([]);
  });

  test("a non-transient failure writes one thread_failed row, even when the failed event repeats", async () => {
    const state = await setup();
    const chief = await start(state);
    const worker = await delegate(state, chief.threadId);
    await failWith(state, worker.threadId, "context window exceeded");
    await state.harness.behavior.emitThreadEvent("thread.failed", { thread: state.live.get(worker.threadId)!, error: null });
    expect(events(state, "thread_failed")).toEqual([expect.objectContaining({ thread_id: worker.threadId, role: "worker", detail: expect.stringContaining("context window exceeded") })]);
    expect(events(state, "provider_transient")).toEqual([]);
  });

  test("a blocked report writes a blocked row with the first line of the blocker", async () => {
    const state = await setup();
    const chief = await start(state);
    const worker = await delegate(state, chief.threadId);
    await report(state, worker.threadId, { state: "blocked", blocker: "Need the staging key\nsecond line", recommendation: "Ask the owner" });
    expect(events(state, "blocked")).toEqual([expect.objectContaining({ thread_id: worker.threadId, detail: "Need the staging key" })]);
  });

  test("a gate reviewer's request_changes writes one row per rejected worker, with no round detail; an approve writes none", async () => {
    const state = await setup();
    forgeAnswers(state);
    const chief = await start(state);
    const approved = await delegate(state, chief.threadId, "Approved work", forged(1));
    const rejected = await delegate(state, chief.threadId, "Rejected work", forged(2));
    for (const [worker, verdict] of [[approved, APPROVE], [rejected, REQUEST_CHANGES]] as const) {
      await report(state, worker.threadId, { state: "ready", result: "Done" });
      const { reviewerId } = await startGate(state, chief.threadId, worker.threadId);
      await report(state, reviewerId!, { state: "ready", result: "Reviewed", ...verdict });
    }
    expect(events(state, "request_changes")).toEqual([expect.objectContaining({ thread_id: rejected.threadId, role: "worker", detail: null })]);
  });

  test("an advisor's request_changes on a plan writes plan_review_changes tagged with the advisor", async () => {
    const state = await setup();
    const chief = await start(state);
    const planner = await plan(state, chief.threadId, [{ body: PLAN_FIXTURE }, { body: wave(2) }]);
    await tool(state, "chief_consult", { planThreadId: planner.threadId, title: "Plan", mission: "Review this plan before delegation" }, chief.threadId);
    const advisor = (await status(state)).threads.filter((row) => row.role === "advisor").at(-1)!;
    await report(state, advisor.threadId, { state: "ready", result: "Wave 2 is missing a contract.", verdict: "request_changes" });
    expect(events(state, "plan_review_changes")).toEqual([expect.objectContaining({ thread_id: advisor.threadId, role: "advisor" })]);
  });

  test("completing with skipReview writes review_skipped with its reason; an override writes override, and no tests_skipped row is written", async () => {
    const state = await setup();
    const chief = await start(state);
    const worker = await delegate(state, chief.threadId);
    await completeWorker(state, chief.threadId, worker.threadId);
    expect(events(state).filter((row) => row.thread_id === worker.threadId).map((row) => [row.kind, row.detail])).toEqual([
      ["review_skipped", CLOSE_OUT.skipReview],
    ]);

    const second = await delegate(state, chief.threadId, "Second");
    await report(state, second.threadId, { state: "ready", result: "Done" });
    await tool(state, "chief_complete", { threadId: second.threadId, override: "owner said ship it" }, chief.threadId);
    expect(events(state).filter((row) => row.thread_id === second.threadId).map((row) => [row.kind, row.detail])).toEqual([
      ["override", "owner said ship it"],
    ]);
    expect(events(state, "tests_skipped")).toEqual([]);
  });

  test("chief_stop writes a stopped row with its reason", async () => {
    const state = await setup();
    const chief = await start(state);
    const worker = await delegate(state, chief.threadId);
    state.live.set(worker.threadId, { ...state.live.get(worker.threadId)!, status: "active" });
    await tool(state, "chief_stop", { threadId: worker.threadId, reason: "looping" }, chief.threadId);
    expect(events(state, "stopped")).toEqual([expect.objectContaining({ thread_id: worker.threadId, detail: "looping" })]);
  });

  test("chief_skip_specs writes one plan-scoped row, and a repeat adds none", async () => {
    const state = await setup();
    const { chief, planner } = await specPlan(state);
    await skipSpecs(state, chief.threadId, planner.threadId, "docs are unchanged");
    await skipSpecs(state, chief.threadId, planner.threadId, "docs are unchanged");
    expect(events(state, "specs_skipped")).toEqual([expect.objectContaining({ plan_thread_id: planner.threadId, plan_wave: null, detail: "docs are unchanged" })]);
  });

  test("a nudge writes a chars=N row; a stop writes a stopped row", async () => {
    const state = await setup();
    const chief = await start(state);
    const worker = await delegate(state, chief.threadId);
    state.live.set(worker.threadId, { ...state.live.get(worker.threadId)!, status: "active" });
    await tool(state, "chief_continue", { threadId: worker.threadId, instruction: "Keep going" }, chief.threadId);
    expect(events(state, "nudge")).toEqual([expect.objectContaining({ thread_id: worker.threadId, detail: "chars=10" })]);
    await tool(state, "chief_stop", { threadId: worker.threadId, reason: "stuck" }, chief.threadId);
    expect(events(state, "stopped")).toHaveLength(1);
  });
});

describe("ledger through the real report transaction", () => {
  test("a report that rolls back leaves no blocked row but keeps its own tool_error row; the committed retry leaves one blocked row", async () => {
    const state = await setup();
    const chief = await start(state);
    const worker = await delegate(state, chief.threadId);
    // The report's own outbox write is the last statement of the transaction: failing it rolls the whole report back.
    state.db.exec("CREATE TRIGGER fail_pending BEFORE INSERT ON alert_outbox WHEN NEW.dedupe_key LIKE '%:pending-%' BEGIN SELECT RAISE(ABORT, 'outbox down'); END");
    await expect(report(state, worker.threadId, { state: "blocked", blocker: "Need the staging key", recommendation: "Ask" })).rejects.toThrow();
    expect(events(state, "blocked")).toEqual([]);
    expect(events(state, "tool_error")).toEqual([expect.objectContaining({ thread_id: worker.threadId, detail: expect.stringContaining("chief_report: ") })]);

    state.db.exec("DROP TRIGGER fail_pending");
    await report(state, worker.threadId, { state: "blocked", blocker: "Need the staging key", recommendation: "Ask" });
    expect(events(state, "blocked")).toEqual([expect.objectContaining({ event_id: expect.stringMatching(/^[0-9a-f]{32}$/) })]);
  });
});

describe("tool wrapper (the real registry, only the SDK registration and the ledger are stand-ins)", () => {
  /** Registers one tool through createToolRegistry and returns the execute the SDK would call. */
  function wrapped(inner: () => Promise<unknown>, over: { observe?: () => void; coordinator?: boolean; name?: string } = {}) {
    const registered: { execute: (params: unknown, context: { threadId?: string; projectId?: string }) => Promise<unknown> }[] = [];
    const event = vi.fn(over.observe ?? (() => {}));
    const ctx = {
      bb: { agents: { registerTool: (tool: (typeof registered)[number]) => registered.push(tool) } },
      store: { get: () => ({ thread_id: "thr_x", project_id: "proj_1", role: "worker" }) },
      observe: { event },
      isCoordinator: () => over.coordinator ?? false,
    } as unknown as Ctx;
    const execute = vi.fn(inner);
    createToolRegistry(ctx).registerChiefTool({ name: over.name ?? "chief_probe", description: "probe", inputSchema: {}, execute } as never);
    return { run: () => registered[0]!.execute({}, { threadId: "thr_x", projectId: "proj_1" }), event, execute };
  }

  test("returns the tool's own result object", async () => {
    const result = { sentinel: "result" };
    const probe = wrapped(async () => result);
    await expect(probe.run()).resolves.toBe(result);
    expect(probe.event).not.toHaveBeenCalled();
  });

  test("rethrows the tool's own error object after ledgering it, even when the ledger itself throws", async () => {
    const failure = Object.assign(new Error("first line\nsecond line"), { sentinel: "error" });
    const ledgered = wrapped(async () => { throw failure; });
    await expect(ledgered.run()).rejects.toBe(failure);
    expect(ledgered.event.mock.calls[0]).toEqual(["tool_error", expect.objectContaining({ thread_id: "thr_x" }), "chief_probe: first line"]);

    const broken = wrapped(async () => { throw failure; }, { observe: () => { throw new Error("observer down"); } });
    await expect(broken.run()).rejects.toBe(failure);
    expect(broken.event).toHaveBeenCalledOnce();
  });

  test("a Coordinator caller of a refused tool gets the refusal before the tool runs, and the refusal is ledgered", async () => {
    const name = [...COORDINATOR_REFUSED][0]!;
    const probe = wrapped(async () => "should not run", { coordinator: true, name });
    await expect(probe.run()).rejects.toThrow(coordinatorRefusal(name));
    expect(probe.execute).not.toHaveBeenCalled();
    expect(probe.event.mock.calls[0]).toEqual(["tool_error", expect.anything(), expect.stringContaining(`${name}: `)]);
  });
});
