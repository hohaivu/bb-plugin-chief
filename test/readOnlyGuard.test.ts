import { afterEach, describe, expect, test, vi } from "vitest";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import * as sdkTesting from "@get-bb/plugin-sdk/testing";
import { delegate, disposeAll, setup, start, status } from "./harness";
import { tool } from "./flowHelpers";
import { provideSdk } from "./sdk";

provideSdk(sdkTesting);
vi.mock("node:child_process", async () => (await import("./execMock")).childProcessMock());
afterEach(disposeAll);

// Contracts (docs/specs/plan-chains.md "Command Guard", plan-2 of the read-only guard): startPlan and startResearcher publish the guard and mark the
// new thread read-only, and its environment too only when this launch created that environment as a worktree (never a `reuse` spawn, a shared
// checkout or Chief's environment); a failed publish or mark only warns; startWorker still writes only worker markers; no other role is marked.
describe("read-only guard markers", () => {
  type State = Awaited<ReturnType<typeof setup>>;
  const guardDir = (state: State) => join(state.storageRoot, "chief", "guard");
  const names = async (state: State, ...path: string[]) => (await readdir(join(guardDir(state), ...path)).catch(() => [] as string[])).sort();
  const warnings = (state: State, text: string) => state.harness.logEntries.filter((entry: { level: string; message: string }) => entry.level === "warn" && entry.message.includes(text)).length;
  const rowOf = async (state: State, role: string) => (await status(state)).threads.find((row) => row.role === role)!.threadId as string;
  const envOf = (state: State, threadId: string) => state.live.get(threadId)!.environmentId as string;
  const plan = (state: State, chief: string, extra: object = {}) => tool(state, "chief_plan", { title: "Add CSV export", mission: "Plan it", ...extra }, chief);
  const research = (state: State, chief: string, extra: object = {}) =>
    state.harness.behavior.callAgentTool("chief_research", { question: "Who calls this?", ...extra }, { threadId: chief, projectId: "proj_1" });

  test("a planner in its own worktree marks its thread and that environment", async () => {
    const state = await setup({ heavyFiles: true });
    const chief = (await start(state)).threadId;
    await plan(state, chief, { branch: "feature/x" });
    const planner = await rowOf(state, "planner");
    expect(envOf(state, planner)).toBe("env_worker");
    expect(await names(state, "read-only", "threads")).toEqual([planner]);
    expect(await names(state, "read-only", "envs")).toEqual(["env_worker"]);
    expect(await readFile(join(guardDir(state), "read-only", "threads", planner), "utf8")).toBe(`${planner}\n`);
    expect(await names(state, "threads")).toEqual([]);
    expect(await names(state)).toEqual(["guard.mjs", "guard.sh", "install.sh", "pi-extension.ts", "read-only"]);
  });

  test("a planner in the project-default environment (not a worktree) marks only its thread, never Chief's environment", async () => {
    const state = await setup({ heavyFiles: true });
    const chief = (await start(state)).threadId;
    await plan(state, chief);
    const planner = await rowOf(state, "planner");
    expect(envOf(state, planner)).not.toBe(envOf(state, chief));
    expect(await names(state, "read-only", "threads")).toEqual([planner]);
    expect(await names(state, "read-only", "envs")).toEqual([]);
  });

  test("a Researcher in a fresh worktree marks its thread and environment; one reusing Chief's environment marks only its thread", async () => {
    const state = await setup({ heavyFiles: true });
    const chief = (await start(state)).threadId;
    await research(state, chief);
    const reusing = await rowOf(state, "researcher");
    expect(state.spawned.findLast((args) => args.pluginMetadata?.role === "researcher").environment.type).toBe("reuse");
    expect(await names(state, "read-only", "threads")).toEqual([reusing]);
    expect(await names(state, "read-only", "envs")).toEqual([]);

    await research(state, chief, { branch: "feature/pr-head" });
    const rows = (await status(state)).threads.filter((row) => row.role === "researcher").map((row) => row.threadId as string);
    const fresh = rows.find((id) => id !== reusing)!;
    expect(await names(state, "read-only", "threads")).toEqual([reusing, fresh].sort());
    expect(await names(state, "read-only", "envs")).toEqual([envOf(state, fresh)]);
    expect(envOf(state, fresh)).not.toBe(envOf(state, chief));
  });

  test("a failed marker write still launches the planner and the Researcher, and warns once each", async () => {
    const state = await setup({ heavyFiles: true });
    state.failWritesMatching(/\/chief\/guard\/read-only\//);
    const chief = (await start(state)).threadId;
    await expect(plan(state, chief, { branch: "feature/x" })).resolves.toContain("Started planner");
    expect(warnings(state, "read-only for the command guard")).toBe(1);
    await expect(research(state, chief)).resolves.toContain("Started Researcher thread");
    expect(warnings(state, "read-only for the command guard")).toBe(2);
    expect(await names(state, "read-only", "threads")).toEqual([]);
  });

  test("a failed environment lookup still leaves the thread marker, warns once and marks no environment", async () => {
    const state = await setup({ heavyFiles: true });
    const chief = (await start(state)).threadId;
    state.harness.sdk.stub("environments.get", async () => { throw new Error("env lookup failed"); });
    await expect(plan(state, chief, { branch: "feature/x" })).resolves.toContain("Started planner");
    expect(await names(state, "read-only", "threads")).toEqual([await rowOf(state, "planner")]);
    expect(await names(state, "read-only", "envs")).toEqual([]);
    expect(warnings(state, "env lookup failed")).toBe(1);
  });

  test("a failed guard publish still launches the planner and warns once", async () => {
    const state = await setup({ heavyFiles: true });
    state.failWritesMatching(/\/chief\/guard\/[^/]+$/);
    const chief = (await start(state)).threadId;
    await expect(plan(state, chief)).resolves.toContain("Started planner");
    expect(warnings(state, "read-only for the command guard")).toBe(1);
  });

  test("a worker writes only its worker marker and no read-only marker", async () => {
    const state = await setup({ heavyFiles: true });
    const chief = (await start(state)).threadId;
    const worker = await delegate(state, chief);
    expect(await names(state, "threads")).toEqual([worker.threadId]);
    expect(await names(state, "read-only")).toEqual([]);
  });
});
