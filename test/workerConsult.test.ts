import { afterEach, describe, expect, test, vi } from "vitest";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import * as sdkTesting from "@get-bb/plugin-sdk/testing";
import { CLOSE_OUT, chiefReview, delegate, disposeAll, execFileMock, ghHead, planTwoWaves, setup, start, status } from "./harness";
import { provideSdk } from "./sdk";

provideSdk(sdkTesting);
vi.mock("node:child_process", async () => (await import("./execMock")).childProcessMock());
afterEach(disposeAll);

// Contracts (plan-1, chief_consult workerThreadId): a read-only, non-gating advisor that diagnoses a stuck or blocked worker in the worker's own environment.
describe("chief_consult workerThreadId", () => {
  type State = Awaited<ReturnType<typeof setup>>;
  const as = (threadId: string) => ({ threadId, projectId: "proj_1" });
  const ask = { title: "Totals", mission: "Why do totals go negative?" };
  const consult = (state: State, chief: string, extra: object) => state.harness.behavior.callAgentTool("chief_consult", { ...ask, ...extra }, as(chief));
  const advisors = (state: State) => state.db.prepare(`SELECT thread_id, state, worker_thread_id, plan_thread_id, branch, advised_at FROM managed_threads WHERE role='advisor' ORDER BY created_at, rowid`).all() as any[];
  const names = async (state: State, ...path: string[]) => (await readdir(join(state.storageRoot, "chief", "guard", ...path)).catch(() => [] as string[])).sort();
  // A raw write reaches the store's row cache on its next write, so a throwaway delegation follows it.
  const setRow = async (state: State, chief: string, threadId: string, state_: string) => { state.db.prepare(`UPDATE managed_threads SET state=? WHERE thread_id=?`).run(state_, threadId); await delegate(state, chief, "Reload"); };
  const setLive = (state: State, threadId: string, patch: object) => state.live.set(threadId, { ...state.live.get(threadId)!, ...patch });

  test("refuses no target, both targets and a branch with a worker before any thread exists, as a tool and through the CLI", async () => {
    const state = await setup();
    const chief = await start(state);
    const worker = await delegate(state, chief.threadId, "Fix checkout totals", { branch: "feature/fix-checkout-totals" });
    const spawned = state.spawned.length;
    await expect(consult(state, chief.threadId, {})).rejects.toThrow(/planThreadId or workerThreadId/);
    await expect(consult(state, chief.threadId, { planThreadId: "thr_plan", workerThreadId: worker.threadId })).rejects.toThrow(/one of workerThreadId or planThreadId/);
    await expect(consult(state, chief.threadId, { workerThreadId: worker.threadId, branch: "feature/x" })).rejects.toThrow(/omit branch/);
    for (const [args, error] of [
      [[], /Pass planThreadId or workerThreadId/],
      [["--plan-thread", "thr_plan", "--worker-thread", worker.threadId], /Use one of workerThreadId or planThreadId/],
      [["--worker-thread", worker.threadId, "--branch", "feature/x"], /omit branch/],
    ] as const) {
      const cli = await state.harness.behavior.runCli(["consult", "--title", "Totals", "--mission", "Why?", ...args], as(chief.threadId));
      expect(cli.exitCode).toBe(1);
      expect(cli.stderr).toMatch(error);
    }
    expect(state.spawned).toHaveLength(spawned);
    expect(advisors(state)).toEqual([]);

    const valid = await state.harness.behavior.runCli(["consult", "--title", "Totals", "--mission", "Why?", "--worker-thread", worker.threadId, "--json"], as(chief.threadId));
    expect(valid.exitCode, valid.stderr).toBe(0);
    expect(advisors(state)).toMatchObject([{ worker_thread_id: worker.threadId, plan_thread_id: null }]);
  });

  test("refuses a non-Chief caller and every target that is not a controlled worker", async () => {
    const state = await setup();
    const chief = await start(state);
    const opts = as(chief.threadId);
    const worker = await delegate(state, chief.threadId);
    const { planner } = await planTwoWaves(state, chief.threadId);
    await consult(state, chief.threadId, { planThreadId: planner.threadId });
    const planAdvisor = advisors(state)[0].thread_id as string;
    const reviewed = await delegate(state, chief.threadId, "Reviewed", { branch: "feature/reviewed", prUrl: "https://github.com/acme/shop/pull/8" });
    execFileMock.mockImplementation(async (file: string, args: string[]) => ({ stdout: file === "gh" && args[0] === "pr" ? ghHead("feature/reviewed") : "" }));
    await state.harness.behavior.callAgentTool("chief_report", { state: "ready", result: "Ready" }, as(reviewed.threadId));
    await chiefReview(state, chief.threadId, { workerThreadId: reviewed.threadId });
    const reviewer = (await status(state)).threads.find((row) => row.role === "reviewer")!.threadId as string;
    await state.harness.behavior.callAgentTool("chief_research", { question: "Who calls this?" }, opts);
    const researcher = (await status(state)).threads.find((row) => row.role === "researcher")!.threadId as string;
    const otherChief = await state.harness.behavior.callRpc("create", { projectId: "proj_1" }) as { threadId: string };
    const before = { spawned: state.spawned.length, advisors: advisors(state).length };

    await expect(consult(state, otherChief.threadId, { workerThreadId: worker.threadId })).rejects.toThrow(/No managed worker .* for this Chief/);
    await expect(consult(state, worker.threadId, { workerThreadId: worker.threadId })).rejects.toThrow(/active registered Chief/);
    for (const target of [planner.threadId, planAdvisor, reviewer, researcher, chief.threadId, "thr_unknown"]) {
      await expect(state.harness.behavior.callAgentTool("chief_consult", { ...ask, workerThreadId: target }, opts)).rejects.toThrow(/No managed (worker|thread)/);
    }
    expect({ spawned: state.spawned.length, advisors: advisors(state).length }).toEqual(before);
  });

  test.each(["worker", "designer", "spec-writer"])("starts one read-only advisor in a %s's own environment", async (kind) => {
    const state = await setup({ heavyFiles: true });
    const chief = await start(state);
    const worker = await delegate(state, chief.threadId, "Fix checkout totals", { kind });
    const planReviews = state.db.prepare(`SELECT thread_id, plan_review FROM managed_threads WHERE plan_review IS NOT NULL`).all();

    const reply = await consult(state, chief.threadId, { workerThreadId: worker.threadId }) as string;
    expect(reply).toContain(`chief_delegate (replaces: ${worker.threadId}`);
    expect(reply).toContain("nothing waits on it");
    // chief_delegate refuses a Spec Writer replacement without an explicit kind.
    if (kind === "spec-writer") expect(reply).toContain(`(replaces: ${worker.threadId}, kind: `);
    const [advisor, ...rest] = advisors(state);
    expect(rest).toEqual([]);
    expect(advisor).toMatchObject({ worker_thread_id: worker.threadId, plan_thread_id: null, branch: null });
    expect(state.spawned.at(-1)).toMatchObject({ pluginMetadata: { role: "advisor" }, environment: { type: "reuse", environmentId: state.live.get(worker.threadId)!.environmentId } });
    expect(await names(state, "read-only", "threads")).toEqual([advisor.thread_id]);
    expect(await names(state, "read-only", "envs")).toEqual([]);
    expect(state.db.prepare(`SELECT thread_id, plan_review FROM managed_threads WHERE plan_review IS NOT NULL`).all()).toEqual(planReviews);
  });

  test.each([
    ["blocked by chief_stop", async (state: State, worker: string, chief: string) => {
      setLive(state, worker, { status: "active" });
      await state.harness.behavior.callAgentTool("chief_stop", { threadId: worker, reason: "looping" }, as(chief));
    }],
    ["failed", async (state: State, worker: string, chief: string) => setRow(state, chief, worker, "failed")],
    ["idle", async () => undefined],
  ])("admits a consult on a worker that is %s", async (_name, arrange) => {
    const state = await setup();
    const chief = await start(state);
    const worker = await delegate(state, chief.threadId);
    await arrange(state, worker.threadId, chief.threadId);
    await consult(state, chief.threadId, { workerThreadId: worker.threadId });
    expect(advisors(state)).toHaveLength(1);
  });

  test("refuses a busy, complete, deleted or archived worker and spawns nothing", async () => {
    const state = await setup();
    const chief = await start(state);
    const worker = await delegate(state, chief.threadId);
    const spawned = state.spawned.length;
    const refuses = (pattern: RegExp) => expect(consult(state, chief.threadId, { workerThreadId: worker.threadId })).rejects.toThrow(pattern);

    for (const status of ["active", "starting", "stopping", "pending"]) {
      setLive(state, worker.threadId, { status });
      await expect(consult(state, chief.threadId, { workerThreadId: worker.threadId })).rejects.toThrow(/starting a consult/);
    }
    setLive(state, worker.threadId, { status: "idle", deletedAt: 1 });
    await expect(consult(state, chief.threadId, { workerThreadId: worker.threadId })).rejects.toThrow(/not consultable/);
    setLive(state, worker.threadId, { deletedAt: null, archivedAt: 1 });
    await expect(consult(state, chief.threadId, { workerThreadId: worker.threadId })).rejects.toThrow(/not consultable/);
    setLive(state, worker.threadId, { archivedAt: null });
    await setRow(state, chief.threadId, worker.threadId, "complete");
    await refuses(/not consultable/);
    expect(state.spawned).toHaveLength(spawned + 1); // the reload delegation only
  });

  test("allows one open advisor per worker, naming it until it advises, fails or is stopped", async () => {
    const state = await setup();
    const chief = await start(state);
    const worker = await delegate(state, chief.threadId);
    const again = () => consult(state, chief.threadId, { workerThreadId: worker.threadId });
    await again();
    const first = advisors(state)[0].thread_id as string;

    await expect(again()).rejects.toThrow(new RegExp(`wait for ${first}`));
    await state.harness.behavior.emitThreadEvent("thread.idle", { thread: { ...state.live.get(first)!, status: "idle" }, lastAssistantText: "done" });
    await expect(again()).rejects.toThrow(new RegExp(`chief_continue \\(threadId: ${first}\\)`));
    expect(advisors(state)).toHaveLength(1);

    await setRow(state, chief.threadId, first, "failed");
    await again();
    const second = advisors(state)[1].thread_id as string;
    await expect(again()).rejects.toThrow(new RegExp(`wait for ${second}`));
    await state.harness.behavior.callAgentTool("chief_report", { state: "ready", result: "Root cause: a stale fixture." }, as(second));
    expect(advisors(state)[1].advised_at).not.toBeNull();
    await again();
    expect(advisors(state)).toHaveLength(3);
  });

  test("two concurrent consults on one worker start exactly one advisor", async () => {
    const state = await setup();
    const chief = await start(state);
    const worker = await delegate(state, chief.threadId);
    const results = await Promise.allSettled([1, 2].map(() => consult(state, chief.threadId, { workerThreadId: worker.threadId })));
    expect(results.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(advisors(state)).toHaveLength(1);
    expect(state.spawned.filter((entry) => entry.pluginMetadata?.role === "advisor")).toHaveLength(1);
  });

  test("a fresh consult is admitted after blocked advice and after the advisor is stopped", async () => {
    const state = await setup();
    const chief = await start(state);
    const worker = await delegate(state, chief.threadId);
    const again = () => consult(state, chief.threadId, { workerThreadId: worker.threadId });
    await again();
    const first = advisors(state)[0].thread_id as string;
    await state.harness.behavior.callAgentTool("chief_report", { state: "blocked", blocker: "Cannot reach the repo", recommendation: "Retry later" }, as(first));
    await again();
    const second = advisors(state)[1].thread_id as string;
    setLive(state, second, { status: "active" });
    await state.harness.behavior.callAgentTool("chief_stop", { threadId: second, reason: "looping" }, as(chief.threadId));
    await again();
    expect(advisors(state)).toHaveLength(3);
  });

  test("is not a gate: replaces and chief_complete behave as with no advisor, and the ready alert routes to a replacement", async () => {
    const state = await setup();
    const chief = await start(state);
    const stuck = await delegate(state, chief.threadId);
    await setRow(state, chief.threadId, stuck.threadId, "blocked");
    await consult(state, chief.threadId, { workerThreadId: stuck.threadId });
    const advisor = advisors(state)[0].thread_id as string;
    const replaced = await state.harness.behavior.runCli(["delegate", "--title", "Fix again", "--mission", "Patch it", "--replaces", stuck.threadId, "--json"], as(chief.threadId));
    expect(replaced.exitCode, replaced.stderr).toBe(0);

    const done = await delegate(state, chief.threadId, "Other");
    await state.harness.behavior.callAgentTool("chief_report", { state: "ready", result: "Ready" }, as(done.threadId));
    await consult(state, chief.threadId, { workerThreadId: done.threadId });
    await state.harness.behavior.callAgentTool("chief_complete", { threadId: done.threadId, result: "Landed", ...CLOSE_OUT }, as(chief.threadId));
    expect((await status(state)).threads.find((row) => row.threadId === done.threadId)?.state).toBe("complete");

    // No verdict is needed; the alert and Pending name the replacement route and where the advice is.
    await state.harness.behavior.callAgentTool("chief_report", { state: "ready", result: "Root cause: a stale fixture." }, as(advisor));
    const alert = state.sent.at(-1).input[0].text as string;
    expect(alert).toContain("Advisor report");
    expect(alert).toContain(`chief_delegate (replaces: ${stuck.threadId}`);
    expect(alert).toContain(advisor);
  });

  test("a Spec Writer advisor's ready alert and Pending name the replacement with an explicit kind and where the advice is", async () => {
    const state = await setup();
    const chief = await start(state);
    const writer = await delegate(state, chief.threadId, "Docs", { kind: "spec-writer" });
    await consult(state, chief.threadId, { workerThreadId: writer.threadId });
    const advisor = advisors(state)[0].thread_id as string;
    await state.harness.behavior.callAgentTool("chief_report", { state: "ready", result: "Root cause: a stale fixture." }, as(advisor));
    const route = `chief_delegate (replaces: ${writer.threadId}, kind: `;
    const alert = state.sent.at(-1).input[0].text as string;
    expect(alert).toContain(route);
    expect(alert).toMatch(/its advice: \S+/);
    const pending = await state.harness.behavior.runCli(["status", "--project", "proj_1"], as(chief.threadId));
    expect(pending.stdout).toContain(route);
  });

  test("rerouting a stopped worker advisor names a fresh worker consult and the replacement", async () => {
    const state = await setup();
    const chief = await start(state);
    const worker = await delegate(state, chief.threadId);
    await consult(state, chief.threadId, { workerThreadId: worker.threadId });
    const advisor = advisors(state)[0].thread_id as string;
    setLive(state, advisor, { status: "active" });
    const text = await state.harness.behavior.callAgentTool("chief_stop", { threadId: advisor, reason: "looping" }, as(chief.threadId)) as string;
    expect(text).toContain(`chief_consult (workerThreadId: ${worker.threadId})`);
    expect(text).toContain(`chief_delegate (replaces: ${worker.threadId}`);
  });
});
