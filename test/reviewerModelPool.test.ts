import { readFile } from "node:fs/promises";
import { afterEach, describe, expect, test, vi } from "vitest";
import * as sdkTesting from "@get-bb/plugin-sdk/testing";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { deduplicateSelections, drawFromShuffleBag, formatModelSelection, type PoolCandidate } from "../src/core/modelPool";
import { MIGRATIONS } from "../src/db/migrations";
import { rpcContract } from "../src/rpcContract";
import { dailyWorld, restoreEnv } from "./dailyFixture";
import { readyIdle, tool } from "./flowHelpers";
import { forgeAnswers, forged } from "./gateForge";
import { AGENT_SKILL_IDS, HEAD_SHA, delegate, disposeAll, execFileMock, setup, start } from "./harness";
import { provideSdk } from "./sdk";
import { executionFlags, hasSpawn } from "./spawnLine";

provideSdk(sdkTesting);
vi.mock("node:child_process", async () => (await import("./execMock")).childProcessMock());
afterEach(async () => {
  restoreEnv();
  await disposeAll();
});

const MODEL_A = { providerId: "codex", model: "gpt-6-astra", reasoningLevel: "high" } as const;
const MODEL_B = { providerId: "claude-code", model: "claude-opus-5", reasoningLevel: "high" } as const;
const MODEL_C = { providerId: "acp-antigravity", model: "gemini-3-pro", reasoningLevel: "high" } as const;
const MODEL_A_MED = { providerId: "codex", model: "gpt-6-astra", reasoningLevel: "medium" } as const;

describe("shuffle-bag model pool (unit)", () => {
  test("deduplicateSelections drops exact duplicates but keeps distinct reasoning levels", () => {
    expect(deduplicateSelections([MODEL_A, MODEL_B, MODEL_A, MODEL_A_MED, MODEL_B])).toEqual([
      MODEL_A,
      MODEL_B,
      MODEL_A_MED,
    ]);
  });

  test("drawFromShuffleBag keeps counts equal per round and never lets a model lead by more than 1", () => {
    const entries = [
      { key: "a", entry: MODEL_A, weight: 1, picked: 0 },
      { key: "b", entry: MODEL_B, weight: 1, picked: 0 },
      { key: "c", entry: MODEL_C, weight: 1, picked: 0 },
    ] satisfies PoolCandidate[];
    const counts = new Map<string, number>([["a", 0], ["b", 0], ["c", 0]]);
    // Deterministic pseudo-random sequence covering all positions across rounds.
    let step = 0;
    const rng = () => ((step++ * 0.37) % 1);

    for (let i = 0; i < 30; i++) {
      const draw = drawFromShuffleBag(entries, rng)!;
      expect(draw).not.toBeNull();
      if (draw.resetRound) {
        for (const item of entries) item.picked = 0;
      }
      draw.chosen.picked++;
      counts.set(draw.chosen.key, (counts.get(draw.chosen.key) ?? 0) + 1);
      const values = [...counts.values()];
      expect(Math.max(...values) - Math.min(...values)).toBeLessThanOrEqual(1);
    }
    expect([...counts.values()]).toEqual([10, 10, 10]);
  });

  test("adding a model mid-round or recovering from cooldown causes no catch-up storm", () => {
    // Models B and C ran for 5 rounds while A was cooling; A returns with picked=false.
    const bag: PoolCandidate<string>[] = [
      { key: "b", entry: "B", weight: 1, picked: 1 },
      { key: "c", entry: "C", weight: 1, picked: 0 },
      { key: "a", entry: "A", weight: 1, picked: 0 },
    ];
    // Remaining in current round: C and A (each picked at most once before reset).
    const roundPicks: string[] = [];
    for (let i = 0; i < 2; i++) {
      const draw = drawFromShuffleBag(bag, () => 0.99)!;
      expect(draw.resetRound).toBe(false);
      draw.chosen.picked++;
      roundPicks.push(draw.chosen.entry);
    }
    expect(roundPicks.sort()).toEqual(["A", "C"]);
    // Next draw resets the round across all 3 healthy entries.
    const next = drawFromShuffleBag(bag, () => 0)!;
    expect(next.resetRound).toBe(true);
  });

  test("weights 3/1/1 give 3/1/1 picks in every round", () => {
    const bag: PoolCandidate<string>[] = [
      { key: "a", entry: "A", weight: 3, picked: 0 },
      { key: "b", entry: "B", weight: 1, picked: 0 },
      { key: "c", entry: "C", weight: 1, picked: 0 },
    ];
    let step = 0;
    const rng = () => ((step++ * 0.37) % 1);
    const total = new Map<string, number>();
    let round = new Map<string, number>();
    for (let i = 0; i < 25; i++) {
      const draw = drawFromShuffleBag(bag, rng)!;
      expect(draw.resetRound).toBe(i > 0 && i % 5 === 0);
      if (draw.resetRound) {
        expect(Object.fromEntries(round)).toEqual({ A: 3, B: 1, C: 1 });
        round = new Map();
        for (const item of bag) item.picked = 0;
      }
      draw.chosen.picked++;
      expect(draw.chosen.picked).toBeLessThanOrEqual(draw.chosen.weight);
      round.set(draw.chosen.entry, (round.get(draw.chosen.entry) ?? 0) + 1);
      total.set(draw.chosen.entry, (total.get(draw.chosen.entry) ?? 0) + 1);
    }
    expect(Object.fromEntries(total)).toEqual({ A: 15, B: 5, C: 5 });
  });

  test("with every weight 1 the draw matches the old equal-share formula", () => {
    const oldDraw = (bag: PoolCandidate<string>[], r: number) => {
      const unpicked = bag.filter((c) => c.picked === 0);
      const pool = unpicked.length === 0 ? bag : unpicked;
      const clamped = Math.max(0, Math.min(0.999999999999, r));
      return { chosen: pool[Math.min(pool.length - 1, Math.floor(clamped * pool.length))]!, resetRound: unpicked.length === 0 };
    };
    for (const pickedBits of [[0, 0, 0, 0], [1, 0, 1, 0], [0, 1, 1, 1], [1, 1, 1, 1]]) {
      const bag = pickedBits.map((picked, i) => ({ key: String(i), entry: String(i), weight: 1, picked }));
      for (let r = -0.1; r <= 1.1; r += 0.013) {
        expect(drawFromShuffleBag(bag, () => r)).toEqual(oldDraw(bag, r));
      }
    }
  });

  test("a weight lowered below picked counts as used up, never negative", () => {
    const bag: PoolCandidate<string>[] = [
      { key: "a", entry: "A", weight: 1, picked: 3 },
      { key: "b", entry: "B", weight: 2, picked: 1 },
    ];
    for (const r of [0, 0.5, 0.99]) {
      expect(drawFromShuffleBag(bag, () => r)).toMatchObject({ chosen: { entry: "B" }, resetRound: false });
    }
    bag[1]!.picked = 2;
    expect(drawFromShuffleBag(bag, () => 0)).toMatchObject({ chosen: { entry: "A" }, resetRound: true });
  });

  test("setReviewerPool input accepts weights 1-10 only and defaults a missing weight to 1", () => {
    const input = rpcContract.setReviewerPool.input;
    expect(input.parse({ hostId: "h", selections: [MODEL_A] }).selections[0]!.weight).toBe(1);
    expect(input.parse({ hostId: "h", selections: [{ ...MODEL_A, weight: 10 }] }).selections[0]!.weight).toBe(10);
    for (const weight of [0, -1, 1.5, 11]) {
      expect(input.safeParse({ hostId: "h", selections: [{ ...MODEL_A, weight }] }).success).toBe(false);
    }
  });
});

describe("reviewer pool migration", () => {
  test("weight column defaults existing pool rows to 1 and keeps picked and position", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "chief-pool-weight-migration", agentSkillIds: AGENT_SKILL_IDS });
    const db = bb.storage.database();
    bb.storage.migrate(db, MIGRATIONS.slice(0, MIGRATIONS.findIndex((statement) => statement.includes("ADD COLUMN weight"))));
    db.prepare(`INSERT INTO chief_model_pool (host_id, role, provider_id, model, reasoning_level, picked, position, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run("host_1", "reviewer", "codex", "gpt-6-astra", "high", 1, 2, 5);
    bb.storage.migrate(db, MIGRATIONS);
    expect(db.prepare(`SELECT picked, position, weight FROM chief_model_pool`).all()).toEqual([{ picked: 1, position: 2, weight: 1 }]);
    await harness.lifecycle.dispose();
  });

  test("seeds chief_model_pool from existing reviewer rows while keeping chief_models intact", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "chief-pool-migration", agentSkillIds: AGENT_SKILL_IDS });
    const db = bb.storage.database();
    const beforePoolIndex = MIGRATIONS.findIndex((statement) => statement.includes("chief_model_pool"));
    bb.storage.migrate(db, MIGRATIONS.slice(0, beforePoolIndex));
    db.prepare(`INSERT INTO chief_models (host_id, role, provider_id, model, reasoning_level, updated_at) VALUES (?, ?, ?, ?, ?, ?)`)
      .run("host_1", "reviewer", "claude-code", "claude-opus-5", "high", 123);
    db.prepare(`INSERT INTO chief_models (host_id, role, provider_id, model, reasoning_level, updated_at) VALUES (?, ?, ?, ?, ?, ?)`)
      .run("host_1", "worker", "codex", "gpt-6-astra", "high", 124);

    bb.storage.migrate(db, MIGRATIONS);

    expect(db.prepare(`SELECT host_id, role, provider_id, model, reasoning_level, picked, position, updated_at FROM chief_model_pool`).all())
      .toEqual([{
        host_id: "host_1",
        role: "reviewer",
        provider_id: "claude-code",
        model: "claude-opus-5",
        reasoning_level: "high",
        picked: 0,
        position: 0,
        updated_at: 123,
      }]);
    expect(db.prepare(`SELECT role, model FROM chief_models ORDER BY role`).all()).toEqual([
      { role: "reviewer", model: "claude-opus-5" },
      { role: "worker", model: "gpt-6-astra" },
    ]);
    await harness.lifecycle.dispose();
  });
});

describe("reviewer model pool integration", () => {
  test("setReviewerPool round-trips weights in order and keeps each kept entry's picked count", async () => {
    const state = await setup({ projectPath: "/oracle/checkout" });
    await state.harness.behavior.callRpc("setReviewerPool", { hostId: "host_1", selections: [{ ...MODEL_A, weight: 3 }, MODEL_B] });
    state.db.prepare(`UPDATE chief_model_pool SET picked=2 WHERE model=?`).run(MODEL_A.model);
    await state.harness.behavior.callRpc("setReviewerPool", {
      hostId: "host_1",
      selections: [{ ...MODEL_C, weight: 10 }, { ...MODEL_A, weight: 3 }, { ...MODEL_B, weight: 2 }],
    });
    const config = await state.harness.behavior.callRpc("modelConfiguration", null);
    expect(config.hosts[0]!.reviewerPool.map((entry: { model: string; weight: number }) => [entry.model, entry.weight])).toEqual([
      [MODEL_C.model, 10], [MODEL_A.model, 3], [MODEL_B.model, 2],
    ]);
    expect(state.db.prepare(`SELECT picked FROM chief_model_pool WHERE model=?`).get(MODEL_A.model)).toEqual({ picked: 2 });
  });

  test("a draw paused in catalog discovery uses the weights and counts current when it resumes", async () => {
    const state = await setup({ projectPath: "/oracle/checkout" });
    stubPr();
    await state.harness.behavior.callRpc("setReviewerPool", { hostId: "host_1", selections: [MODEL_A, MODEL_B] });
    state.db.prepare(`UPDATE chief_model_pool SET picked=1`).run();
    const chief = (await start(state)).threadId;
    state.setCallerPermissionMode("auto");
    const reads = state.catalogReads.length;
    const release = state.pauseCatalog();
    const paused = tool(state, "chief_review", { branch: "feature/r1" }, chief);
    await vi.waitFor(() => expect(state.catalogReads.length).toBeGreaterThan(reads));
    await state.harness.behavior.callRpc("setReviewerPool", { hostId: "host_1", selections: [{ ...MODEL_A, weight: 10 }, MODEL_B] });
    // A second Reviewer draw that took A while the first one waited.
    state.db.prepare(`UPDATE chief_model_pool SET picked=2 WHERE model=?`).run(MODEL_A.model);
    const random = vi.spyOn(Math, "random").mockReturnValue(0.95);
    release();
    await paused;
    random.mockRestore();
    // Stale weights (1, 1) would reset the round and pick B; current weights leave A eight picks.
    expect(state.spawned.filter((s) => s.pluginMetadata?.role === "reviewer").map((s) => s.model)).toEqual([MODEL_A.model]);
    expect(state.db.prepare(`SELECT model, picked FROM chief_model_pool ORDER BY position`).all()).toEqual([
      { model: MODEL_A.model, picked: 3 }, { model: MODEL_B.model, picked: 1 },
    ]);
  });

  const PR = "https://github.com/acme/shop/pull/8";

  function stubPr() {
    execFileMock.mockImplementation(async (file: string, args: string[]) => {
      if (file === "gh" && args[0] === "pr" && args[1] === "view") {
        return { stdout: JSON.stringify({ headRefName: "feature/x", headRefOid: HEAD_SHA, baseRefName: "main" }), stderr: "" };
      }
      return { stdout: "", stderr: "" };
    });
  }

  test("distributes equally across reviewer and Option B lens helpers, records review_model, and formats reply + inspect", async () => {
    const state = await setup({ projectPath: "/oracle/checkout" });
    stubPr();
    await state.harness.behavior.callRpc("setReviewerPool", {
      hostId: "host_1",
      selections: [MODEL_A, MODEL_B, MODEL_C],
    });
    const chief = (await start(state)).threadId;
    state.setCallerPermissionMode("auto");

    // 3 branch reviews -> 3 draws = 1 full round across the 3-model pool.
    const branchReplies: string[] = [];
    for (const branch of ["feature/r1", "feature/r2", "feature/r3"]) {
      branchReplies.push(String(await tool(state, "chief_review", { branch }, chief)));
    }
    const branchReviewers = state.spawned.filter((s) => s.pluginMetadata?.role === "reviewer");
    expect(branchReviewers).toHaveLength(3);
    expect(new Set(branchReviewers.map((s) => `${s.providerId}/${s.model}@${s.reasoningLevel}`))).toEqual(
      new Set([formatModelSelection(MODEL_A), formatModelSelection(MODEL_B), formatModelSelection(MODEL_C)]),
    );
    for (let i = 0; i < 3; i++) {
      const s = branchReviewers[i]!;
      expect(branchReplies[i]).toContain(`Model: ${formatModelSelection(s)}.`);
    }

    // Gate review: 1 reviewer + 4 helpers = 5 draws across the 3-model pool.
    // Mixed-provider permissionModeFor: acp-antigravity does not support "auto", claude-code and codex do.
    await tool(state, "chief_delegate", { title: "Fix totals", mission: "Do it.", unplannedReason: "Bounded fixture", branch: "feature/x", prUrl: PR }, chief);
    const worker = (state.db.prepare(`SELECT thread_id FROM managed_threads WHERE role='worker'`).get() as any).thread_id as string;
    await readyIdle(state, worker);
    const gateReply = String(await tool(state, "chief_review", { workerThreadId: worker }, chief));
    const gateReviewerSpawn = state.spawned.filter((s) => s.pluginMetadata?.role === "reviewer").at(-1)!;
    const gateReviewerRow = state.db.prepare(`SELECT thread_id FROM managed_threads WHERE role='reviewer' ORDER BY created_at DESC, rowid DESC LIMIT 1`).get() as { thread_id: string };
    expect(gateReply).toContain(`Model: ${formatModelSelection(gateReviewerSpawn)}.`);

    const helperLines = String(gateReviewerSpawn.prompt).split("\n").filter(hasSpawn);
    expect(helperLines).toHaveLength(4);
    const all3Flags = [MODEL_A, MODEL_B, MODEL_C].map((m) => executionFlags(m));
    const helperModelsUsed = helperLines.map((line) => {
      const matched = [MODEL_A, MODEL_B, MODEL_C].find((m) => line.includes(executionFlags(m)));
      expect(matched).toBeDefined();
      if (matched!.providerId === "acp-antigravity") expect(line).not.toContain("--permission-mode");
      else expect(line).toContain("--permission-mode auto");
      return formatModelSelection(matched!);
    });
    expect(all3Flags.length).toBe(3);
    // Across 5 draws (1 reviewer + 4 helpers) after an exact 3-draw round, every model appears 1 or 2 times.
    const counts = new Map<string, number>();
    for (const m of [formatModelSelection(gateReviewerSpawn), ...helperModelsUsed]) {
      counts.set(m, (counts.get(m) ?? 0) + 1);
    }
    expect(counts.size).toBe(3);
    const vals = [...counts.values()];
    expect(Math.max(...vals) - Math.min(...vals)).toBeLessThanOrEqual(1);

    // Observability: chief_events has review_model, and chief_inspect prints Model + Helper models.
    const eventRow = state.db.prepare(`SELECT detail FROM chief_events WHERE thread_id=? AND kind='review_model'`).get(gateReviewerRow.thread_id) as { detail: string };
    const parsedEvent = JSON.parse(eventRow.detail);
    expect(parsedEvent.reviewer).toBe(formatModelSelection(gateReviewerSpawn));
    expect(Object.keys(parsedEvent.helpers)).toEqual(["ux", "simplicity", "edge-cases", "security"]);

    const inspected = String(await tool(state, "chief_inspect", { threadId: gateReviewerRow.thread_id }, chief));
    expect(inspected).toContain(`Model: ${formatModelSelection(gateReviewerSpawn)}`);
    expect(inspected).toContain("Helper models:");
  });

  async function failedGateReview(selections: unknown[]) {
    const state = await setup({ projectPath: "/oracle/checkout" });
    stubPr();
    await state.harness.behavior.callRpc("setReviewerPool", { hostId: "host_1", selections });
    const chief = (await start(state)).threadId;
    await tool(state, "chief_delegate", { title: "Fix totals", mission: "Do it.", unplannedReason: "Bounded fixture", branch: "feature/x", prUrl: PR }, chief);
    const worker = (state.db.prepare(`SELECT thread_id FROM managed_threads WHERE role='worker'`).get() as any).thread_id as string;
    await readyIdle(state, worker);
    const before = state.spawned.length;
    state.failNextSpawn();
    await expect(tool(state, "chief_review", { workerThreadId: worker }, chief)).rejects.toThrow(/could not start its reviewer/);
    expect(state.spawned.length).toBe(before);
    expect(state.db.prepare(`SELECT 1 FROM managed_threads WHERE role='reviewer'`).get()).toBeUndefined();
    expect(state.db.prepare(`SELECT 1 FROM chief_events WHERE kind='review_model'`).get()).toBeUndefined();
    return state.db.prepare(`SELECT model, picked FROM chief_model_pool ORDER BY position`).all();
  }

  test("a failed gate reviewer launch refunds the reviewer pick and all four helper picks", async () => {
    // Weights 3+3 hold all 5 draws in one round, so the refund restores the exact start.
    expect(await failedGateReview([{ ...MODEL_A, weight: 3 }, { ...MODEL_B, weight: 3 }])).toEqual([
      { model: MODEL_A.model, picked: 0 }, { model: MODEL_B.model, picked: 0 },
    ]);
  });

  test("a refund after a round reset leaves the drawn rows below zero as credit for the new round", async () => {
    const random = vi.spyOn(Math, "random").mockReturnValue(0);
    // 5 draws over weights 1+1 reset twice: picks A, B, (reset) A, B, (reset) A end at A=1, B=0; refunds take 3 from A, 2 from B.
    const rows = await failedGateReview([MODEL_A, MODEL_B]);
    random.mockRestore();
    expect(rows).toEqual([{ model: MODEL_A.model, picked: -2 }, { model: MODEL_B.model, picked: -2 }]);
  });

  test("a failed branch review refund leaves the counts of an earlier successful draw untouched", async () => {
    const state = await setup({ projectPath: "/oracle/checkout" });
    await state.harness.behavior.callRpc("setReviewerPool", { hostId: "host_1", selections: [{ ...MODEL_A, weight: 3 }, { ...MODEL_B, weight: 3 }] });
    const chief = (await start(state)).threadId;
    await tool(state, "chief_review", { branch: "feature/ok" }, chief);
    const after = state.db.prepare(`SELECT model, picked FROM chief_model_pool ORDER BY position`).all();
    state.failNextSpawn();
    await expect(tool(state, "chief_review", { branch: "feature/fail" }, chief)).rejects.toThrow();
    expect(state.db.prepare(`SELECT model, picked FROM chief_model_pool ORDER BY position`).all()).toEqual(after);
  });

  test("quota failover skips cooling models, throws earliest reset when all cool, and resumes without a catch-up storm", async () => {
    const state = await setup({ projectPath: "/oracle/checkout" });
    forgeAnswers(state);
    await state.harness.behavior.callRpc("setReviewerPool", {
      hostId: "host_1",
      selections: [MODEL_A, MODEL_B],
    });
    const chief = (await start(state)).threadId;

    // Put MODEL_A on cooldown -> pool draws only MODEL_B.
    const futureA = Date.now() + 30 * 60_000;
    state.db.prepare(`INSERT INTO provider_cooldowns (provider_id, model, until_at, reason, updated_at) VALUES (?, ?, ?, ?, ?)`)
      .run(MODEL_A.providerId, MODEL_A.model, futureA, "429", Date.now());

    await tool(state, "chief_review", { branch: "feature/b1" }, chief);
    await tool(state, "chief_review", { branch: "feature/b2" }, chief);
    await tool(state, "chief_review", { branch: "feature/b2b" }, chief);
    const spawns = state.spawned.filter((s) => s.pluginMetadata?.role === "reviewer");
    expect(spawns.map((s) => s.model)).toEqual([MODEL_B.model, MODEL_B.model, MODEL_B.model]);

    // Cool MODEL_B too (later reset than MODEL_A) -> chief_review throws naming earliest reset (MODEL_A).
    const futureB = Date.now() + 60 * 60_000;
    state.db.prepare(`INSERT INTO provider_cooldowns (provider_id, model, until_at, reason, updated_at) VALUES (?, ?, ?, ?, ?)`)
      .run(MODEL_B.providerId, MODEL_B.model, futureB, "429", Date.now());
    await expect(tool(state, "chief_review", { branch: "feature/b3" }, chief))
      .rejects.toThrow(new RegExp(`All models in the reviewer pool.*${new Date(futureA).toISOString().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));

    // Cooldown expires. Shuffle-bag state is MODEL_A.picked=0, MODEL_B.picked=1 (draws while A cooled did not
    // advance the round), so b4 must be MODEL_A and closes the round; b5+b6 then form one fresh round of A and B.
    // A catch-up storm (A owed for b1..b2b) would draw A repeatedly and fail the b5/b6 assertion.
    // Branch reviews spawn no helpers, so every draw below is a reviewer draw.
    state.db.prepare(`UPDATE provider_cooldowns SET until_at=0`).run();
    const beforeRecovery = state.spawned.length;
    await tool(state, "chief_review", { branch: "feature/b4" }, chief);
    expect(state.spawned.slice(beforeRecovery).map((s) => s.model)).toEqual([MODEL_A.model]);
    const beforeRound = state.spawned.length;
    await tool(state, "chief_review", { branch: "feature/b5" }, chief);
    await tool(state, "chief_review", { branch: "feature/b6" }, chief);
    expect(state.spawned.slice(beforeRound).map((s) => s.model).sort()).toEqual([MODEL_A.model, MODEL_B.model].sort());
  });

  test("unusable entry is skipped and flagged per entry; all-unusable pool falls back to BB default", async () => {
    const state = await setup({ projectPath: "/oracle/checkout" });
    const STALE = { providerId: "codex", model: "gpt-deleted", reasoningLevel: "high" };
    await state.harness.behavior.callRpc("setReviewerPool", {
      hostId: "host_1",
      selections: [STALE, MODEL_B],
    });
    const config1 = await state.harness.behavior.callRpc("modelConfiguration", null);
    expect(config1.hosts[0]!.reviewerPool).toEqual([
      { ...STALE, weight: 1, unusable: true },
      { ...MODEL_B, weight: 1, unusable: false },
    ]);
    expect(config1.hosts[0]!.unusable).not.toContain("reviewer");

    const chief = (await start(state)).threadId;
    await tool(state, "chief_review", { branch: "feature/u1" }, chief);
    expect(state.spawned.at(-1)).toMatchObject({ providerId: MODEL_B.providerId, model: MODEL_B.model });

    // Now make the whole pool unusable -> flagged in unusable[] and spawns fall back to BB default (no providerId/model).
    await state.harness.behavior.callRpc("setReviewerPool", {
      hostId: "host_1",
      selections: [STALE],
    });
    const config2 = await state.harness.behavior.callRpc("modelConfiguration", null);
    expect(config2.hosts[0]!.unusable).toContain("reviewer");
    await tool(state, "chief_review", { branch: "feature/u2" }, chief);
    expect(state.spawned.at(-1)).not.toHaveProperty("providerId");
  });

  test("lifecycle 429 alert tells Chief to call chief_review again when another pool model is healthy, else keeps no-replacement guidance", async () => {
    const state = await setup({ projectPath: "/oracle/checkout" });
    await state.harness.behavior.callRpc("setReviewerPool", {
      hostId: "host_1",
      selections: [MODEL_A, MODEL_B],
    });
    const chief = (await start(state)).threadId;
    await tool(state, "chief_review", { branch: "feature/alt" }, chief);
    const revId = (state.db.prepare(`SELECT thread_id FROM managed_threads WHERE role='reviewer'`).get() as { thread_id: string }).thread_id;

    state.live.set(revId, { ...state.live.get(revId)!, providerId: MODEL_A.providerId });
    state.setThreadExecution({ model: MODEL_A.model });
    await state.harness.behavior.emitThreadEvent("thread.active", { thread: state.live.get(revId)! });
    state.seedEvents(revId, [{ type: "provider/error", createdAt: Date.now(), data: { message: "Provider error", detail: "429 usage_limit_reached" } }]);
    await state.harness.behavior.emitThreadEvent("thread.failed", { thread: state.live.get(revId)!, error: null });

    const pooledAlert = state.sent.at(-1).input[0].text as string;
    expect(pooledAlert).toContain("Other models in the Reviewer pool are still available: call chief_review again");
    expect(pooledAlert).not.toContain("Do not spawn a replacement:");

    // Now test single-model pool -> keeps "Do not spawn a replacement:".
    await state.harness.behavior.callRpc("setReviewerPool", {
      hostId: "host_1",
      selections: [MODEL_A],
    });
    const state2 = await setup({ projectPath: "/oracle/checkout" });
    await state2.harness.behavior.callRpc("setReviewerPool", { hostId: "host_1", selections: [MODEL_A] });
    const chief2 = (await start(state2)).threadId;
    await tool(state2, "chief_review", { branch: "feature/single" }, chief2);
    const rev2 = (state2.db.prepare(`SELECT thread_id FROM managed_threads WHERE role='reviewer'`).get() as { thread_id: string }).thread_id;
    state2.live.set(rev2, { ...state2.live.get(rev2)!, providerId: MODEL_A.providerId });
    state2.setThreadExecution({ model: MODEL_A.model });
    await state2.harness.behavior.emitThreadEvent("thread.active", { thread: state2.live.get(rev2)! });
    state2.seedEvents(rev2, [{ type: "provider/error", createdAt: Date.now(), data: { message: "Provider error", detail: "429 usage_limit_reached" } }]);
    await state2.harness.behavior.emitThreadEvent("thread.failed", { thread: state2.live.get(rev2)!, error: null });
    expect(state2.sent.at(-1).input[0].text).toContain("Do not spawn a replacement:");
  });

  test("daily report counts review_model in scorecard without consuming failure detail slots", async () => {
    const state = await setup();
    const world = await dailyWorld(state);
    const hour = Date.now() - 3_600_000;
    const insert = state.db.prepare(`INSERT INTO chief_events (event_id, at, thread_id, kind, detail) VALUES (?, ?, ?, ?, ?)`);
    for (let i = 0; i < 200; i++) insert.run(`st-${i}`, hour + i, `thr_f${i}`, "stall", `stall ${i}`);
    insert.run("rm-1", hour + 500, "thr_r", "review_model", JSON.stringify({ reviewer: "codex/gpt-6-astra@high" }));
    const report = await readFile((await world.run()).path!, "utf8");
    expect(report).toContain("200× stall");
    expect(report).toMatch(/\| review_model \| 1 \| 0 \|/);
  });
});
