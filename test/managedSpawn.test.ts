import { describe, expect, test } from "vitest";
import { createManagedSpawn, worktreeEnvironment } from "../src/research/managedSpawn";

function setup(syncBranch: (projectId: string, branch: string) => Promise<void>, sectionId: string | null = "sec_1") {
  const order: string[] = [];
  const inputs: object[] = [];
  const { launch } = createManagedSpawn({
    host: { threads: { spawn: async (input: object) => { order.push("spawn"); inputs.push(input); return { id: "thr_new", status: "running" }; } } } as never,
    db: {} as never,
    spawnExecution: async () => ({}),
    ensureSection: async () => "sec_1",
    readRules: async () => undefined,
    lifecycleOwner: async () => ({}),
    insertThread: () => undefined,
    persistBrief: async () => undefined,
    syncBranch: async (...args) => { order.push(`sync:${args.join(":")}`); await syncBranch(...args); },
  });
  const run = (environment: unknown, opts?: { baseSynced?: boolean }) => launch(
    { execution: {}, sectionId: sectionId ?? undefined },
    { projectId: "proj", environment: environment as never, ...opts, title: "t", prompt: "p" },
    { role: "worker", chiefThreadId: "thr_chief" },
  );
  return { order, inputs, run };
}

describe("managedSpawn launch branch sync", () => {
  test("syncs a named-branch managed worktree before the spawn, and still spawns when the sync resolves", async () => {
    const { order, run } = setup(async () => undefined);
    await run(worktreeEnvironment("h", "feat"));
    expect(order).toEqual(["sync:proj:feat", "spawn"]);
  });

  test("waits for the sync to finish before it spawns", async () => {
    let release = () => {};
    const { order, run } = setup(() => new Promise<void>((resolve) => { release = resolve; }));
    const launched = run(worktreeEnvironment("h", "feat"));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(order).toEqual(["sync:proj:feat"]);
    release();
    await launched;
    expect(order).toEqual(["sync:proj:feat", "spawn"]);
  });

  test("baseSynced: true skips syncBranch for a named-branch managed worktree and is not passed to the host", async () => {
    const { order, inputs, run } = setup(async () => undefined);
    await run(worktreeEnvironment("h", "chief-research/main"), { baseSynced: true });
    expect(order).toEqual(["spawn"]);
    expect(Object.hasOwn(inputs[0]!, "baseSynced")).toBe(false);
  });

  test.each([
    ["default base", worktreeEnvironment("h")],
    ["reuse", { type: "reuse", threadId: "thr_old" }],
    ["project-default", { type: "project-default" }],
  ])("never syncs a %s environment", async (_name, environment) => {
    const { order, run } = setup(async () => undefined);
    await run(environment);
    expect(order).toEqual(["spawn"]);
  });
});

describe("managedSpawn launch section", () => {
  // No host extras means no sections: the spawn input must not own a sectionId key at all.
  test.each([["absent", null], ["present", "sec_1"]])("a %s section reaches the port input only when it has a value", async (_name, sectionId) => {
    const { inputs, run } = setup(async () => undefined, sectionId);
    await run({ type: "project-default" });
    expect(Object.hasOwn(inputs[0]!, "sectionId")).toBe(sectionId !== null);
    if (sectionId) expect(inputs[0]).toMatchObject({ sectionId });
  });
});
