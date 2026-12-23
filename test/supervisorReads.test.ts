import { afterEach, describe, expect, test, vi } from "vitest";
import * as sdkTesting from "@get-bb/plugin-sdk/testing";
import { disposeAll, setup } from "./harness";
import { provideSdk } from "./sdk";

provideSdk(sdkTesting);
vi.mock("node:child_process", async () => (await import("./execMock")).childProcessMock());
const reads = vi.hoisted(() => ({ all: 0 }));
vi.mock("../src/db/threadStore", async (original) => {
  const actual = await original<typeof import("../src/db/threadStore")>();
  return {
    ...actual,
    createThreadStore: (...args: Parameters<typeof actual.createThreadStore>) => {
      const store = actual.createThreadStore(...args);
      return { ...store, all: () => { reads.all++; return store.all(); } };
    },
  };
});
afterEach(disposeAll);

// Contract: a supervisor tick reads every row a fixed number of times, however many idle linked Chiefs it checks.
describe("supervisor tick full-row reads", () => {
  test("one and several idle linked Chiefs cost the same", async () => {
    const state = await setup();
    const call = (tool: string, params: object, threadId: string) =>
      state.harness.behavior.callAgentTool(tool, params, { threadId, projectId: "proj_1" }) as Promise<string>;
    const created = await state.harness.behavior.runCli(["create", "--project", "proj_1", "--json"], { projectId: "proj_1" });
    const coordinator = (JSON.parse(created.stdout!) as { threadId: string }).threadId;
    await call("chief_coordinate", {}, coordinator);
    const addIdleChild = async () => {
      const id = /in thread (thr_\w+)/.exec(await call("chief_spawn", { request: "Do the task", context: "Goal: done" }, coordinator))![1]!;
      state.live.set(id, { ...state.live.get(id)!, status: "idle" });
      await state.harness.behavior.emitThreadEvent("thread.idle", { thread: state.live.get(id)!, lastAssistantText: "done" });
    };
    const tickReads = async () => {
      await state.supervisorCycle(); // settles what the new rows made due
      reads.all = 0;
      await state.supervisorCycle();
      return reads.all;
    };

    await addIdleChild();
    const one = await tickReads();
    await addIdleChild();
    await addIdleChild();
    expect(one).toBeGreaterThan(0);
    expect(await tickReads()).toBe(one);
  });
});
