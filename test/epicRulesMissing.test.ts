import { afterEach, expect, test, vi } from "vitest";
import * as sdkTesting from "@get-bb/plugin-sdk/testing";
import { disposeAll, setup, start } from "./harness";
import { provideSdk } from "./sdk";

provideSdk(sdkTesting);
vi.mock("node:child_process", async () => (await import("./execMock")).childProcessMock());
// Neither the built nor the source epic-rules.md can be read.
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const readFileSync = ((path: unknown, ...rest: unknown[]) => {
    if (String(path).endsWith("epic-rules.md")) throw new Error("ENOENT");
    return (actual.readFileSync as (...args: unknown[]) => unknown)(path, ...rest);
  }) as typeof actual.readFileSync;
  return { ...actual, default: { ...actual, readFileSync }, readFileSync };
});
afterEach(disposeAll);

// Contract: chief_plan epic mode with no rules file refuses before any spawn; the default mode still starts.
test("epic mode without epic-rules.md is refused and spawns nothing", async () => {
  const state = await setup({ heavyFiles: true });
  const chief = await start(state);
  const opts = { threadId: chief.threadId, projectId: "proj_1" };
  const before = state.spawned.length;
  await expect(state.harness.behavior.callAgentTool("chief_plan", { mission: "Add sessions", mode: "epic" }, opts)).rejects.toThrow(/epic-rules\.md/);
  expect(state.spawned).toHaveLength(before);
  await state.harness.behavior.callAgentTool("chief_plan", { mission: "Add sessions" }, opts);
  expect(state.spawned).toHaveLength(before + 1);
});
