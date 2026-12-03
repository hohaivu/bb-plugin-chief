import { afterEach, describe, expect, test, vi } from "vitest";
import * as sdkTesting from "@get-bb/plugin-sdk/testing";
import { MIGRATIONS } from "../src/db/migrations";
import { createThreadStore } from "../src/db/threadStore";
import { cleanupEligible, cleanupIndex, taskPullRequests, type CleanupRow } from "../src/forge/cleanup";
import type { ManagedRow } from "../src/types";
import { disposeAll } from "./harness";
import { type GateWorld, gateWorld } from "./gateWorld";
import { provideSdk } from "./sdk";

provideSdk(sdkTesting);
vi.mock("node:child_process", async () => (await import("./execMock")).childProcessMock());

// Contracts (plan: delta store reload and O(n) cleanup, audit findings 1+2): at ~10k mostly finished rows a write's reload re-reads only
// the changed rows and keeps the cache equal to a full load; the cleanup computation is linear; a cleanup pass spends no forge
// lookup on a thread that already has a job, and asks newest first.

const disposals: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.useRealTimers();
  while (disposals.length) await disposals.pop()!();
  await disposeAll();
});

const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!;
const FINISHED = ["complete", "deleted", "archived"];

describe("store at 10k rows", () => {
  test("a one-row write reloads only that row, and the cache always equals a full load", () => {
    const { bb, harness } = sdkTesting.createFakePluginHost({ pluginId: "store-scale" });
    disposals.push(() => harness.lifecycle.dispose());
    const db = bb.storage.database();
    bb.storage.migrate(db, MIGRATIONS);
    const insert = db.prepare(`INSERT INTO managed_threads (thread_id, role, project_id, chief_thread_id, title, state, status, result, created_at, updated_at) VALUES (?, 'worker', 'proj_1', 'thr_chief', ?, ?, 'idle', ?, ?, ?)`);
    const result = "r".repeat(3500);
    const base = Date.now() - 10_100_000;
    db.transaction(() => {
      for (let i = 0; i < 10_000; i++) insert.run(`thr_old${i}`, `Old ${i}`, FINISHED[i % 3], result, base + i * 1000, base + i * 1000);
      for (let i = 0; i < 100; i++) insert.run(`thr_live${i}`, `Live ${i}`, "active", null, base + 10_000_000 + i, base + 10_000_000 + i);
    })();
    let reloads = 0;
    const store = createThreadStore<ManagedRow>(db, { onReload: () => { reloads++; } });
    const fresh = () => db.prepare(`SELECT * FROM managed_threads ORDER BY created_at ASC, rowid ASC`).all();

    const timings: number[] = [];
    for (let i = 0; i < 20; i++) {
      const before = new Map(store.rows());
      const target = `thr_live${i}`;
      const start = performance.now();
      store.recordState(target, "active", `busy ${i}`, Date.now());
      timings.push(performance.now() - start);
      for (const [id, row] of store.rows()) if (id !== target) expect(row).toBe(before.get(id));
      expect(store.get(target)!.status).toBe(`busy ${i}`);
    }
    expect(reloads).toBe(20);
    const writeReload = median(timings);
    console.log(`[storeScale] write+reload median at 10,100 rows: ${writeReload.toFixed(2)} ms`);

    store.insert({ threadId: "thr_new1", role: "worker", projectId: "proj_1", title: "New" });
    store.recordState("thr_new1", "active", "busy", Date.now());
    store.batch(() => {
      store.recordState("thr_live50", "complete", "done", Date.now());
      store.insert({ threadId: "thr_new2", role: "worker", projectId: "proj_1", title: "New 2" });
      store.recordState("thr_old7", "deleted", "gone", Date.now());
    });
    expect(reloads).toBe(23);
    expect(() => store.batch(() => { store.recordState("thr_live51", "complete", "x", Date.now()); throw new Error("rollback"); })).toThrow("rollback");
    expect(store.get("thr_live51")!.state).toBe("active");
    db.prepare(`UPDATE managed_threads SET title='raw' WHERE thread_id='thr_old9'`).run();
    store.reload();
    expect(store.get("thr_old9")!.title).toBe("raw");
    insert.run("thr_early", "Early", "complete", null, base - 5, base - 5); // older than every cached row: forces a full load
    store.refresh();
    expect(store.all()).toEqual(fresh());
    expect(store.all()[0]!.thread_id).toBe("thr_early");
    expect(writeReload).toBeLessThan(25);
  });
});

describe("store raw-write equivalence", () => {
  const setup = () => {
    const { bb, harness } = sdkTesting.createFakePluginHost({ pluginId: "store-raw" });
    disposals.push(() => harness.lifecycle.dispose());
    const db = bb.storage.database();
    bb.storage.migrate(db, MIGRATIONS);
    const insert = db.prepare(`INSERT INTO managed_threads (thread_id, role, project_id, chief_thread_id, title, state, status, created_at, updated_at) VALUES (?, 'worker', 'proj_1', 'thr_chief', ?, 'active', 'idle', ?, ?)`);
    insert.run("thr_a", "A", 1, 1);
    insert.run("thr_b", "B", 2, 2);
    insert.run("thr_c", "C", 3, 3);
    const store = createThreadStore<ManagedRow>(db, { onReload: () => {} });
    const oracle = () => db.prepare(`SELECT * FROM managed_threads ORDER BY created_at ASC, rowid ASC`).all();
    return { db, store, oracle };
  };

  test("a moved row, a tied timestamp with a lower rowid and a renamed id match SQL after one refresh, keeping other rows", () => {
    const { db, store, oracle } = setup();
    const b = store.get("thr_b");
    db.prepare(`UPDATE managed_threads SET created_at=9 WHERE thread_id='thr_a'`).run();
    store.refresh();
    expect(store.all()).toEqual(oracle());
    expect(store.get("thr_b")).toBe(b);
    db.prepare(`INSERT INTO managed_threads (rowid, thread_id, role, project_id, chief_thread_id, title, state, status, created_at, updated_at) VALUES (0, 'thr_tie', 'worker', 'proj_1', 'thr_chief', 'T', 'active', 'idle', 9, 9)`).run();
    store.refresh();
    expect(store.all()).toEqual(oracle());
    db.prepare(`UPDATE managed_threads SET thread_id='thr_c2' WHERE thread_id='thr_c'`).run();
    store.refresh();
    expect(store.all()).toEqual(oracle());
    expect(store.get("thr_c")).toBeUndefined();
    expect(store.get("thr_b")).toBe(b);
  });

  test("every write takes a higher rev whatever rev it supplies, also after a rollback and on the upsert path", () => {
    const { db, store, oracle } = setup();
    const rev = (id: string) => (db.prepare(`SELECT rev FROM managed_threads WHERE thread_id=?`).get(id) as { rev: number }).rev;
    store.recordState("thr_b", "active", "busy", 5);
    const high = rev("thr_b");
    db.prepare(`UPDATE managed_threads SET title='revised', rev=0 WHERE thread_id='thr_b'`).run();
    expect(rev("thr_b")).toBeGreaterThan(high);
    store.refresh();
    expect(store.get("thr_b")!.title).toBe("revised");
    expect(() => db.transaction(() => { db.prepare(`UPDATE managed_threads SET title='lost' WHERE thread_id='thr_a'`).run(); throw new Error("rollback"); })()).toThrow("rollback");
    db.prepare(`UPDATE managed_threads SET title='kept' WHERE thread_id='thr_a'`).run();
    store.refresh();
    expect(store.get("thr_a")!.title).toBe("kept");
    db.prepare(`INSERT INTO managed_threads (thread_id, role, project_id, chief_thread_id, title, state, status, created_at, updated_at) VALUES ('thr_a', 'worker', 'proj_1', 'thr_chief', 'up', 'active', 'idle', 1, 1) ON CONFLICT(thread_id) DO UPDATE SET title=excluded.title`).run();
    store.refresh();
    expect(store.get("thr_a")!.title).toBe("up");
    expect(store.all()).toEqual(oracle());
  });
});

describe("cleanup at 10k rows", () => {
  test("eligibility and task pull requests over every eligible row stay linear", () => {
    const rows: CleanupRow[] = [];
    const row = (over: Partial<CleanupRow> & Pick<CleanupRow, "thread_id" | "role">): CleanupRow => ({
      state: "complete", project_id: "proj_1", chief_thread_id: "thr_chief", worker_thread_id: null, plan_thread_id: null, plan_wave: null,
      replaces_thread_id: null, plan_waves: null, cleanup_approved_at: null, pr_url: null, ...over,
    });
    for (let plan = 0; plan < 1000; plan++) {
      const planner = `thr_plan${plan}`;
      rows.push(row({ thread_id: planner, role: "planner", plan_waves: JSON.stringify([{}, {}]) }));
      for (let wave = 1; wave <= 2; wave++) {
        // A replacement chain: the first attempt is replaced, the second is approved.
        const first = `thr_w${plan}_${wave}a`;
        rows.push(row({ thread_id: first, role: "worker", plan_thread_id: planner, plan_wave: wave, pr_url: `https://github.com/a/b/pull/${plan * 10 + wave}` }));
        rows.push(row({ thread_id: `thr_w${plan}_${wave}b`, role: "worker", plan_thread_id: planner, plan_wave: wave, replaces_thread_id: first, cleanup_approved_at: plan % 2 ? 1 : null }));
      }
      rows.push(row({ thread_id: `thr_adv${plan}`, role: "advisor", plan_thread_id: planner }));
      rows.push(row({ thread_id: `thr_rev${plan}`, role: "reviewer" }));
      for (let extra = 0; extra < 3; extra++) rows.push(row({ thread_id: `thr_x${plan}_${extra}`, role: "worker", state: "deleted" }));
    }
    const reviewerTargets = (id: string) => id.startsWith("thr_rev") ? [`thr_w${id.slice(7)}_1b`] : [];
    const start = performance.now();
    const index = cleanupIndex(rows);
    const eligible = cleanupEligible(index, reviewerTargets);
    let urls = 0;
    for (const id of eligible) urls += taskPullRequests(index.byId.get(id)!, index, (reviewer) => reviewerTargets(reviewer).map((worker_thread_id) => ({ worker_thread_id, pr_url: null }))).size;
    const elapsed = performance.now() - start;
    console.log(`[storeScale] cleanup over ${rows.length} rows (${eligible.size} eligible): ${elapsed.toFixed(1)} ms`);
    expect(eligible.size).toBe(500 * 7); // odd plans: planner, 4 workers, advisor, reviewer
    expect(urls).toBeGreaterThan(0);
    expect(elapsed).toBeLessThan(200);
  });
});

describe("observeCleanup at scale", () => {
  const MIN = 60_000;
  const lookupUrls = (world: GateWorld) => world.git.calls.filter((call) => call[0] === "gh" && call.includes("state,headRefOid")).map((call) => `https://github.com/${call[call.indexOf("--repo") + 1]}/pull/${call[3]}`);
  const job = (world: GateWorld, id: string) => world.state.db.prepare(`SELECT step FROM cleanup_jobs WHERE thread_id=?`).get(id);
  const approved = async (world: GateWorld, title: string, prUrl: string, at: number) => {
    const worker = await world.worker(title, { prUrl });
    world.state.db.prepare(`UPDATE managed_threads SET state='complete', cleanup_approved_at=?, updated_at=? WHERE thread_id=?`).run(at, at, worker.threadId);
    return worker.threadId;
  };

  test("an eligible thread that already has a job, in any step, costs no forge lookup", async () => {
    const world = await gateWorld({ cleanup: true });
    // archive and branch jobs re-check their merge in the jobs loop by design; the enqueue skip is what this pins.
    const steps = ["teardown", "storage", "done"];
    const now = Date.now();
    for (const [i, step] of steps.entries()) {
      const id = await approved(world, `Old ${i}`, `https://github.com/acme/shop/pull/${200 + i}`, now - MIN);
      world.state.db.prepare(`INSERT INTO cleanup_jobs (thread_id, chief_thread_id, project_id, step, step_at, created_at, updated_at) VALUES (?, ?, 'proj_1', ?, ?, ?, ?)`)
        .run(id, world.chief, step, now, now, now);
    }
    world.git.prState = "OPEN";
    await world.state.supervisorCycle();
    expect(lookupUrls(world)).toEqual([]);
  });

  test("old approved rows with open PRs do not starve a newly finished worker", async () => {
    const world = await gateWorld({ cleanup: true });
    const now = Date.now();
    for (let i = 0; i < 12; i++) await approved(world, `Old ${i}`, `https://github.com/acme/shop/pull/${300 + i}`, now - (100 - i) * MIN);
    const fresh = await approved(world, "Fresh", "https://github.com/acme/shop/pull/999", now);
    world.git.prState = "OPEN";
    world.git.prStates.set("https://github.com/acme/shop/pull/999", "MERGED");
    await world.state.supervisorCycle();
    expect(lookupUrls(world)[0]).toBe("https://github.com/acme/shop/pull/999");
    expect(lookupUrls(world).length).toBe(10);
    expect(job(world, fresh)).toBeDefined();
  });

  test("after a restart a queued archive job still gets its merge proof against a saturated backlog of open PRs", async () => {
    const world = await gateWorld({ cleanup: true });
    const now = Date.now();
    const old = await approved(world, "Queued", "https://github.com/acme/shop/pull/500", now - 200 * MIN);
    world.state.db.prepare(`INSERT INTO cleanup_jobs (thread_id, chief_thread_id, project_id, step, step_at, created_at, updated_at) VALUES (?, ?, 'proj_1', 'archive', ?, ?, ?)`)
      .run(old, world.chief, now, now, now);
    for (let i = 0; i < 30; i++) await approved(world, `Open ${i}`, `https://github.com/acme/shop/pull/${600 + i}`, now - i * MIN);
    world.git.prState = "OPEN";
    world.git.prStates.set("https://github.com/acme/shop/pull/500", "MERGED");
    await world.state.supervisorCycle();
    const urls = lookupUrls(world);
    expect(urls[0]).toBe("https://github.com/acme/shop/pull/500");
    expect(urls.length).toBe(10);
    expect(urls).toContain("https://github.com/acme/shop/pull/600"); // the newest candidate still progresses
  });
});
