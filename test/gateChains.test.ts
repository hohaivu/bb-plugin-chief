import { afterEach, describe, expect, test, vi } from "vitest";
import * as sdkTesting from "@get-bb/plugin-sdk/testing";
import { MIGRATIONS } from "../src/db/migrations";
import { createThreadStore, type GateTarget } from "../src/db/threadStore";
import type { ManagedRow } from "../src/types";
import { disposeAll } from "./harness";
import { type GateWorld, gateWorld } from "./gateWorld";
import { provideSdk } from "./sdk";

provideSdk(sdkTesting);
vi.mock("node:child_process", async () => (await import("./execMock")).childProcessMock());
afterEach(disposeAll);

// Contracts (one fix run per fix chain): a plan gate with unstacked chains admits one fix run per branch that has routed findings,
// each brief carries only its branch's findings, a second run on a branch is refused, and a stacked plan keeps one fix run on its first target.
const refused = (world: GateWorld, params: object) => world.refusal(world.delegateTo(params));
const waves = (stackOn?: number) => [{ path: "/p/plan-1.md", dependsOn: [] }, { path: "/p/plan-2.md", dependsOn: [], ...(stackOn ? { stackOn } : {}) }];

/** A plan gate over two ready workers on their own branches, the reviewer's request_changes tagging one finding per branch (or only `only`'s). */
async function twoBranchGate(world: GateWorld, opts: { stackOn?: number; only?: "a" | "b"; thirdOnA?: boolean; docs?: boolean } = {}) {
  const { worker: a, reviewer } = await world.gated("First chain");
  const b = await world.worker("Second chain");
  await world.ready(b.threadId);
  const db = world.state.db;
  db.prepare(`INSERT INTO managed_threads (thread_id, role, project_id, chief_thread_id, title, state, status, plan_waves, created_at, updated_at) VALUES ('PLAN', 'planner', 'proj_1', ?, 'Plan', 'complete', 'idle', ?, 1, 1)`)
    .run(world.chief, JSON.stringify(waves(opts.stackOn)));
  const [first] = JSON.parse(world.gate().targets) as GateTarget[];
  const targets = [first!, { ...first!, threadId: b.threadId, branch: b.branch }];
  if (opts.thirdOnA) {
    const c = await world.worker("Also on A");
    await world.ready(c.threadId);
    db.prepare("UPDATE managed_threads SET branch=? WHERE thread_id=?").run(a.branch, c.threadId);
    targets.push({ ...first!, threadId: c.threadId, branch: a.branch });
  }
  db.prepare("UPDATE review_gates SET plan_thread_id='PLAN', targets=? WHERE gate_key=?").run(JSON.stringify(targets), world.gate().gate_key);
  const all = [
    { file: "src/a.ts", line: 1, severity: "blocking", message: `[${a.branch}] Alpha defect` },
    { file: "src/b.ts", line: 2, severity: "blocking", message: `[${b.branch}] Beta defect` },
    { file: "docs/specs/x.md", line: 1, severity: "blocking", message: `[${b.branch}] Docs defect` },
  ];
  const findings = opts.docs === false ? all.slice(0, 2) : opts.only === "a" ? [all[0]!, all[2]!] : opts.only === "b" ? [all[1]!] : all;
  await world.verdict(reviewer, "request_changes", { findings });
  world.setIdle(reviewer);
  return { a, b, reviewer, fixers: () => JSON.parse(world.gate().fixers ?? "{}") as Record<string, string> };
}

describe("a plan gate with unstacked chains", () => {
  test("each chain target is admitted once, each fix run keeps only its own branch's findings", async () => {
    const world = await gateWorld();
    const { a, b, fixers } = await twoBranchGate(world);
    const fixA = await world.delegateTo({ replaces: a.threadId, kind: "worker" });
    const promptA = world.state.spawned.at(-1)!.prompt as string;
    const fixB = await world.delegateTo({ replaces: b.threadId, kind: "worker" });
    const promptB = world.state.spawned.at(-1)!.prompt as string;
    expect(fixers()).toEqual({ [a.branch]: fixA.threadId, [b.branch]: fixB.threadId });
    expect(promptA).toContain("Alpha defect");
    expect(promptA).not.toContain("Beta defect");
    expect(promptB).toContain("Beta defect");
    expect(promptB).not.toContain("Alpha defect");
    for (const prompt of [promptA, promptB]) expect(prompt).not.toContain("Docs defect");
    expect(world.row(fixA.threadId)).toMatchObject({ fix_run: "gate", replaces_thread_id: a.threadId });
    expect(world.row(fixB.threadId)).toMatchObject({ fix_run: "gate", replaces_thread_id: b.threadId });
  });

  test("the gate passes only when every fix run is ready", async () => {
    const world = await gateWorld();
    const { a, b } = await twoBranchGate(world, { docs: false });
    const fixA = await world.delegateTo({ replaces: a.threadId, kind: "worker" });
    const fixB = await world.delegateTo({ replaces: b.threadId, kind: "worker" });
    await world.ready(fixA.threadId);
    await expect(world.complete(a.threadId)).rejects.toThrow(/wait/);
    await world.ready(fixB.threadId);
    await expect(world.complete(a.threadId)).resolves.toBeDefined();
  });

  test("a second run on a branch whose fix run reported is refused", async () => {
    const world = await gateWorld();
    const { a, b } = await twoBranchGate(world);
    const fixA = await world.delegateTo({ replaces: a.threadId, kind: "worker" });
    await world.ready(fixA.threadId);
    expect(await refused(world, { replaces: fixA.threadId, kind: "worker" })).toBe(`The gate already had its fix run (${fixA.threadId}): escalate to the user.`);
    expect(await refused(world, { replaces: a.threadId, kind: "worker" })).toBe(`The gate already had its fix run (${fixA.threadId}): escalate to the user.`);
    await expect(world.delegateTo({ replaces: b.threadId, kind: "worker" })).resolves.toBeDefined();
  });

  test("a chain with no findings is refused", async () => {
    const world = await gateWorld();
    const { b } = await twoBranchGate(world, { only: "a" });
    const message = await refused(world, { replaces: b.threadId, kind: "worker" });
    expect(message).toContain(`needs no fix run on branch ${b.branch}`);
  });

  test("replacing a target that is not its branch's chain names the chain", async () => {
    const world = await gateWorld();
    const { a, b } = await twoBranchGate(world, { thirdOnA: true });
    const third = world.state.db.prepare("SELECT thread_id FROM managed_threads WHERE title='Also on A'").get() as { thread_id: string };
    const message = await refused(world, { replaces: third.thread_id, kind: "worker" });
    expect(message).toContain(`fix chain target ${a.threadId}`);
    // The gate line names one call per branch.
    expect(message).toContain(`chief_delegate (replaces: ${a.threadId}, kind: worker)`);
    expect(message).toContain(`chief_delegate (replaces: ${b.threadId}, kind: worker)`);
  });
});

describe("a plan gate with stacked chains", () => {
  test("keeps one fix run on the first target, with every finding", async () => {
    const world = await gateWorld();
    const { a, b } = await twoBranchGate(world, { stackOn: 1 });
    const message = await refused(world, { replaces: b.threadId, kind: "worker" });
    expect(message).toContain(`fix chain target ${a.threadId}`);
    const fix = await world.delegateTo({ replaces: a.threadId, kind: "worker" });
    const prompt = world.state.spawned.at(-1)!.prompt as string;
    expect(prompt).toContain("Alpha defect");
    expect(prompt).toContain("Beta defect");
    expect(Object.values(JSON.parse(world.gate().fixers))).toEqual([fix.threadId]);
  });
});

describe("gate fix runs in the store", () => {
  const target = (branch: string): GateTarget => ({ threadId: `T-${branch}`, reportSeq: 1, branch, prUrl: null, headSha: "a".repeat(40), base: "main" });
  /** A store over a migrated db; `seed` writes rows before the last (backfill) migration runs. */
  function openStore(seed?: (db: ReturnType<typeof openDb>["db"]) => void) {
    const { db, bb } = openDb();
    if (seed) { bb.storage.migrate(db, MIGRATIONS.slice(0, MIGRATIONS.findIndex((statement) => statement.includes("json_object(json_extract(targets")))); seed(db); }
    bb.storage.migrate(db, MIGRATIONS);
    return { db, store: createThreadStore<ManagedRow>(db, { onReload: () => undefined }) };
  }
  function openDb() {
    const { bb, harness } = sdkTesting.createFakePluginHost({ pluginId: "gate-fixers" });
    afterEachDispose.push(() => harness.lifecycle.dispose());
    return { bb, db: bb.storage.database() };
  }
  const afterEachDispose: Array<() => Promise<void>> = [];
  afterEach(async () => { while (afterEachDispose.length) await afterEachDispose.pop()!(); });

  test("two runs started in separate batches are both kept, and both are gate actors", () => {
    const { store } = openStore();
    store.batch(() => store.openGate({ gateKey: "k", projectId: "p", chiefThreadId: "c", planThreadId: "P", targets: [target("a"), target("b")], now: 1 }));
    store.batch(() => store.setGateFixer("k", "a", "x"));
    store.batch(() => store.setGateFixer("k", "b", "y"));
    expect(store.gate("k")!.fixers).toEqual({ a: "x", b: "y" });
    for (const id of ["x", "y"]) {
      expect(store.gateFor(id)?.gate_key).toBe("k");
      expect(store.isGateActor(id)).toBe(true);
    }
  });

  test("a legacy fixer_thread_id migrates to the first target's branch", () => {
    const { store } = openStore((db) => db.prepare(`INSERT INTO review_gates (gate_key, project_id, chief_thread_id, targets, fixer_thread_id, created_at) VALUES ('old', 'p', 'c', ?, 'f', 1)`).run(JSON.stringify([target("a"), target("b")])));
    expect(store.gate("old")!.fixers).toEqual({ a: "f" });
    store.batch(() => store.setGateFixer("old", "b", "g"));
    expect(store.gate("old")!.fixers).toEqual({ a: "f", b: "g" });
  });
});
