import { afterEach, describe, expect, test, vi } from "vitest";
import { NO_DEVIATIONS, PLAN_FIXTURE, approvePlan, chiefReview, planFile, delegate, disposeAll, execFileMock, ghHead, rowOf, setup, start, status, wave } from "./harness";
import { readFileSync } from "node:fs";
import { successorOf, type WaveLink } from "../src/plan/waveSchedule";
import * as sdkTesting from "@get-bb/plugin-sdk/testing";
import { provideSdk } from "./sdk";

provideSdk(sdkTesting);
vi.mock("node:child_process", async () => (await import("./execMock")).childProcessMock());
afterEach(disposeAll);

// Contract (plan-1 "plan intake"; docs/specs/report-intake.md, docs/specs/plan-chains.md): a plan is implementation waves only. 1 to 8 waves
// are accepted as a string or an array; the `test` wave flag is refused through the real chief_report tool; the plugin never requires a plan review
// (plan_review stays null whatever the wave count; a `complex` key is stripped, not refused). A persisted legacy test wave (raw `test: true`,
// written before the review gate) is absent, not delegable and not a pending wave; with a worker row on it it is an ordinary wave.
// Everything here runs the real tools; only the forge answer and the legacy plan JSON (written by direct SQL) are seeded.

type State = Awaited<ReturnType<typeof setup>>;
const CTX = (threadId: string) => ({ threadId, projectId: "proj_1" });

async function newPlanner(state: State, chiefId: string, extra: string[] = []) {
  const before = new Set((await status(state)).threads.map((row) => row.threadId));
  const result = await state.harness.behavior.runCli(["plan", "--title", "Rework checkout", "--mission", "Propose how to fix totals", ...extra, "--json"], CTX(chiefId));
  expect(result.exitCode, result.stderr).toBe(0);
  return (await status(state)).threads.find((row) => row.role === "planner" && !before.has(row.threadId))!;
}
const report = (state: State, threadId: string, params: Record<string, unknown>) => state.harness.behavior.callAgentTool("chief_report", params, CTX(threadId));
const waves = (count: number, extra: (n: number) => object = () => ({})) => Array.from({ length: count }, (_, i) => ({ body: i === 0 ? PLAN_FIXTURE : wave(i + 1), dependsOn: i ? [i] : [], ...extra(i + 1) }));

describe("plan intake: wave count and the test flag", () => {
  test.each([
    ["a one-wave string", PLAN_FIXTURE, 1],
    ["a one-wave array", waves(1), 1],
    ["an eight-wave array (plus the Simplify pass)", waves(8), 9],
  ] as [string, string | object[], number][])("%s is accepted", async (_name, plan, count) => {
    const state = await setup();
    const chief = await start(state);
    const planner = await newPlanner(state, chief.threadId);
    await report(state, planner.threadId, { state: "ready", result: "Planned.", plan });
    expect(JSON.parse(rowOf(state, planner.threadId).plan_waves)).toHaveLength(count);
  });

  test("a nine-wave array is refused and stores nothing", async () => {
    const state = await setup();
    const chief = await start(state);
    const planner = await newPlanner(state, chief.threadId);
    await expect(report(state, planner.threadId, { state: "ready", result: "Planned.", plan: waves(9) })).rejects.toThrow("plan has 9 waves; max 8. Merge waves.");
    expect(rowOf(state, planner.threadId).plan_waves).toBeNull();
  });

  test.each([[true], [false]])("a wave with test: %s is refused through chief_report, naming the wave", async (flag) => {
    const state = await setup();
    const chief = await start(state);
    const planner = await newPlanner(state, chief.threadId);
    await expect(report(state, planner.threadId, { state: "ready", result: "Planned.", plan: waves(2, (n) => (n === 2 ? { test: flag } : {})) }))
      .rejects.toThrow("plan wave 2:");
    expect(rowOf(state, planner.threadId).plan_waves).toBeNull();
  });
});

// Contract (plan-chains.md Simplify pass wave): an array plan with 2+ implementation waves stores one more wave, on the highest-numbered chain tip,
// whose plan file repeats that chain's non-design contracts; other plans are stored as the planner wrote them.
// Regression: the wave is skipped, lands on the wrong chain, copies another chain's contracts, or is added to a 1-implementation-wave plan.
describe("plan intake: the Simplify pass wave", () => {
  async function stored(plan: string | object[]) {
    const state = await setup();
    const chief = await start(state);
    const planner = await newPlanner(state, chief.threadId);
    await report(state, planner.threadId, { state: "ready", result: "Planned.", plan });
    const list = JSON.parse(rowOf(state, planner.threadId).plan_waves) as Record<string, unknown>[];
    return { list, state, chief, planner, file: (n: number) => readFileSync(planFile(state, planner.threadId, n), "utf8") };
  }

  test("two implementation waves gain wave 3 on wave 2, with both waves' contracts and no other flags", async () => {
    const { list, file } = await stored(waves(2));
    expect(list).toHaveLength(3);
    const { path: _path, contracts, ...rest } = list[2]!;
    expect(rest).toEqual({ title: "Simplify pass", dependsOn: [2], feature: false, reshape: false });
    expect(contracts).toContain("Totals stay non-negative");
    expect(contracts).toContain("Wave 2 keeps its invariant");
    expect(file(3)).toContain("Wave 2 keeps its invariant");
    expect(file(3)).toMatch(/git diff origin\/\S+\.\.\.HEAD/);
  });

  // Regression: a planner's own `contracts` key replaced (or, empty, dropped) the body-derived contracts of its authored waves.
  test("a JSON-encoded plan's conflicting or empty contracts keys are ignored for authored waves", async () => {
    const base = (await stored(waves(2))).list;
    const { list } = await stored(JSON.stringify(waves(2, (n) => ({ contracts: n === 1 ? "Planner override" : "" }))));
    expect(list).toHaveLength(3);
    for (const i of [0, 1, 2]) expect(list[i]!.contracts).toBe(base[i]!.contracts);
    expect(list[0]!.contracts).toContain("Totals stay non-negative");
    expect(list[2]!.contracts).toContain("Wave 2 keeps its invariant");
  });

  // Regression: an unknown `absent: true` key on a JSON-encoded wave 2 reached the graph, so the pass hung off wave 1 and dropped wave 2's contracts.
  test("a JSON-encoded plan's unknown absent key keeps the authored chain and the pass after wave 2", async () => {
    const { list, state, chief, planner } = await stored(JSON.stringify(waves(2, (n) => (n === 2 ? { absent: true } : {}))));
    expect(list).toHaveLength(3);
    expect(list[1]!.absent).toBeUndefined();
    expect(list[1]!.contracts).toContain("Wave 2 keeps its invariant");
    expect(list[2]!.dependsOn).toEqual([2]);
    expect(list[2]!.contracts).toContain("Wave 2 keeps its invariant");
    expect(successorOf(list as WaveLink[], 2)).toBe(3);
    // The real wave-2 ready handoff routes to the Simplify pass, continuing wave 2's worker.
    await approvePlan(state, chief.threadId, planner.threadId);
    const cli = async (args: string[]) => JSON.parse((await state.harness.behavior.runCli(["delegate", "--title", "Totals", "--mission", "Do it", "--plan-thread", planner.threadId, ...args, "--json"], CTX(chief.threadId))).stdout!) as { threadId: string };
    const w1 = await cli(["--wave", "1", "--branch", "feature/totals"]);
    await report(state, w1.threadId, { state: "ready", result: `Wave 1 done${NO_DEVIATIONS}` });
    const w2 = await cli(["--wave", "2", "--replaces", w1.threadId]);
    await report(state, w2.threadId, { state: "ready", result: `Wave 2 done${NO_DEVIATIONS}` });
    expect(state.sent.at(-1).input[0].text).toContain(`wave: 3, replaces: ${w2.threadId}`);
  });

  test("one design wave and one implementation wave gain nothing", async () => {
    expect((await stored(waves(2, (n) => (n === 1 ? { design: true } : {})))).list).toHaveLength(2);
  });

  test("with two multi-wave chains each tip gets its own pass, in tip order, copying only its chain's contracts", async () => {
    const { list, state, planner } = await stored(waves(4, (n) => (n === 3 ? { dependsOn: [] } : {})));
    expect(list).toHaveLength(6);
    expect(list.slice(4).map((entry) => entry.dependsOn)).toEqual([[2], [4]]);
    expect(list[4]!.contracts).toContain("Wave 2 keeps its invariant");
    expect(list[4]!.contracts).not.toContain("Wave 3 keeps");
    expect(list[5]!.contracts).toContain("Wave 3 keeps its invariant");
    expect(list[5]!.contracts).toContain("Wave 4 keeps its invariant");
    expect(list[5]!.contracts).not.toContain("Totals stay non-negative");
    expect(list[5]!.contracts).not.toContain("Wave 2 keeps");
    // plan_simplify_wave names the first appended pass: the planner's 4 waves + 1.
    expect(rowOf(state, planner.threadId).plan_simplify_wave).toBe(5);
  });

  test("a plan whose chains all have one implementation wave stores no pass and a NULL plan_simplify_wave", async () => {
    const { list, state, planner } = await stored(waves(3, () => ({ dependsOn: [] })));
    expect(list).toHaveLength(3);
    expect(rowOf(state, planner.threadId).plan_simplify_wave).toBeNull();
  });

  test("a chain of 2 and a chain of 1 store one pass on the chain of 2", async () => {
    const { list, state, planner } = await stored(waves(3, (n) => (n === 3 ? { dependsOn: [] } : {})));
    expect(list).toHaveLength(4);
    expect(list[3]!.dependsOn).toEqual([2]);
    expect(rowOf(state, planner.threadId).plan_simplify_wave).toBe(4);
  });

  test("when the highest tip is not the last chain written, the wave still depends on the highest tip", async () => {
    const { list } = await stored(waves(3, (n) => (n === 2 ? { dependsOn: [] } : n === 3 ? { dependsOn: [1] } : {})));
    expect(list[3]!.dependsOn).toEqual([3]);
    expect(list[3]!.contracts).not.toContain("Wave 2 keeps");
  });

  // Regression: a copied "## Extra" heading ends the generated contract section, dropping later contracts and the fixed rules.
  test("a level-1 contract section with a level-2 subheading keeps every contract in the stored wave and its file", async () => {
    const mixed = "# Wave 2\n\n# Contracts to verify\n- First\n## Extra\n- Second";
    const { list, file } = await stored([{ body: PLAN_FIXTURE, dependsOn: [] }, { body: mixed, dependsOn: [1] }]);
    for (const item of ["Totals stay non-negative", "- First", "### Extra\n- Second"]) {
      expect(list[2]!.contracts).toContain(item);
      expect(file(3)).toContain(item);
    }
    // The copied contracts stay inside the generated level-2 contract section: no copied level-1/2 heading follows it.
    const section = file(3).split(/^## Contracts to verify$/m)[1]!;
    expect(section).toContain("- Second");
    expect(section).not.toMatch(/^#{1,2} /m);
  });

  // Regression: the demotion also rewrites a fenced literal, so the copy requires different output than the planner's contract.
  test("a true nested heading drops a level while a fenced literal of the same level stays as written", async () => {
    const fenced = "# Wave 2\n\n# Contracts to verify\n## Nested\n- Output is exactly:\n```md\n## Required section\n```";
    const { list, file } = await stored([{ body: PLAN_FIXTURE, dependsOn: [] }, { body: fenced, dependsOn: [1] }]);
    for (const text of [list[2]!.contracts as string, file(3)]) {
      expect(text).toContain("### Nested");
      expect(text).toContain("```md\n## Required section\n```");
      expect(text).not.toContain("### Required section");
    }
  });

  // Contract (plan-2 wave 2): each wave stores its success criteria, else its verification sections, else no criteria key.
  test("criteria come from Success criteria, else Automated/Manual Verification, else none", async () => {
    const plain = (await stored(waves(4))).list;
    const { list } = await stored(waves(4, (n) => n === 2 ? { body: `${wave(2)}\n\n## Success criteria\n- Totals render` }
      : n === 3 ? { body: `${wave(3)}\n\n## Automated Verification\n- npm test\n\n## Manual Verification\n- Look at it` } : {}));
    expect(list[1]!.criteria).toBe("- Totals render");
    expect(list[2]!.criteria).toContain("- npm test");
    expect(list[2]!.criteria).toContain("- Look at it");
    expect(list[3]).not.toHaveProperty("criteria");
    const strip = ({ path: _p, criteria: _c, ...rest }: Record<string, unknown>) => rest;
    for (const i of [0, 1, 2, 3, 4]) expect(strip(list[i]!)).toEqual(strip(plain[i]!));
  });

  test("a string plan stores one wave", async () => {
    expect((await stored(PLAN_FIXTURE)).list).toHaveLength(1);
  });
});

describe("plan intake: plan_review", () => {
  test.each([
    ["one wave", waves(1)],
    ["two implementation waves", waves(2)],
    ["one implementation wave and one design wave", waves(2, (n) => (n === 1 ? { design: true } : {}))],
    ["two implementation waves and a design wave", waves(3, (n) => (n === 1 ? { design: true } : {}))],
    ["eight implementation waves", waves(8)],
  ] as [string, object[]][])("%s: plan_review stays null", async (_name, plan) => {
    const state = await setup();
    const chief = await start(state);
    const planner = await newPlanner(state, chief.threadId);
    await report(state, planner.threadId, { state: "ready", result: "Planned.", plan });
    expect(rowOf(state, planner.threadId).plan_review).toBeNull();
  });

  test("a `complex` key on a planner's ready report is neither refused nor stored", async () => {
    const state = await setup();
    const chief = await start(state);
    const planner = await newPlanner(state, chief.threadId);
    await report(state, planner.threadId, { state: "ready", result: "Planned.", plan: waves(2), complex: true });
    expect(rowOf(state, planner.threadId).plan_review).toBeNull();
    expect(JSON.parse(rowOf(state, planner.threadId).plan_waves)).toHaveLength(3);
  });

  test("a `complex` key on a non-planner report is not refused either", async () => {
    const state = await setup();
    const chief = await start(state);
    const worker = await delegate(state, chief.threadId);
    await report(state, worker.threadId, { state: "active", result: "Working.", complex: true });
    expect(rowOf(state, worker.threadId).state).toBe("active");
  });

  test("a planner ready report resets a stale `required` to null", async () => {
    const state = await setup();
    const chief = await start(state);
    const planner = await newPlanner(state, chief.threadId);
    await report(state, planner.threadId, { state: "ready", result: "Planned.", plan: waves(2) });
    state.db.prepare("UPDATE managed_threads SET plan_review='required' WHERE thread_id=?").run(planner.threadId);
    await report(state, planner.threadId, { state: "ready", result: "Planned again.", plan: waves(2) });
    expect(rowOf(state, planner.threadId).plan_review).toBeNull();
  });

  test("a revision of a reviewed plan stays null", async () => {
    const state = await setup();
    const chief = await start(state);
    const planner = await newPlanner(state, chief.threadId);
    await report(state, planner.threadId, { state: "ready", result: "Planned.", plan: waves(2) });
    await state.harness.behavior.callAgentTool("chief_consult", { planThreadId: planner.threadId, title: "Plan", mission: "Review this plan" }, CTX(chief.threadId));
    const advisor = (await status(state)).threads.filter((row) => row.role === "advisor").at(-1)!;
    await report(state, advisor.threadId, { state: "ready", result: "Split wave 2.", verdict: "request_changes" });
    expect(rowOf(state, planner.threadId).plan_review).toBe("changes");
    await state.harness.behavior.callAgentTool("chief_plan", { title: "Rework checkout", mission: "Revise it", revises: planner.threadId }, CTX(chief.threadId));
    const revision = (await status(state)).threads.filter((row) => row.role === "planner").at(-1)!;
    expect(revision.threadId).not.toBe(planner.threadId);
    await report(state, revision.threadId, { state: "ready", result: "Revised.", plan: waves(2) });
    expect(rowOf(state, revision.threadId).plan_review).toBeNull();
  });
});

// Contract (plan-chains.md Simplify pass wave): a plan of a two-wave chain 1-2 plus two heads stacked on wave 1, stored through real intake, gains a Simplify
// pass on wave 2; that wave is not an integrate wave, so the review gate keeps wave order and does not pin the fix run to the pass worker.
// Regression: intake stops appending the wave, or the gate counts it as the integrate continuation and pins the fix run to a block branch.
describe("plan intake to review gate: two stacked heads", () => {
  test("the appended Simplify pass on the contract chain does not lead the gate's targets", async () => {
    execFileMock.mockResolvedValue({ stdout: ghHead("feature/w1"), stderr: "" });
    const state = await setup();
    const chief = await start(state);
    const planner = await newPlanner(state, chief.threadId);
    await report(state, planner.threadId, { state: "ready", result: "Planned.", plan: waves(4, (n) => (n > 2 ? { dependsOn: [], stackOn: 1 } : {})) });
    expect(JSON.parse(rowOf(state, planner.threadId).plan_waves)[4]).toMatchObject({ dependsOn: [2] });
    const ids: Record<number, string> = {};
    for (const [n, branch, pr, replaces] of [[1, "w1", 1], [2, "w1", 1, 1], [3, "w3", 3], [4, "w4", 4], [5, "w1", 1, 2]] as [number, string, number, number?][]) {
      const opts = ["delegate", "--title", `Wave ${n}`, "--mission", "Do it", "--plan-thread", planner.threadId, "--wave", String(n), "--branch", `feature/${branch}`, "--pr-url", `https://github.com/o/r/pull/${pr}`, ...(replaces ? ["--replaces", ids[replaces]!] : []), "--json"];
      const out = await state.harness.behavior.runCli(opts, CTX(chief.threadId));
      expect(out.exitCode, out.stderr).toBe(0);
      ids[n] = (JSON.parse(out.stdout!) as { threadId: string }).threadId;
      await report(state, ids[n]!, { state: "ready", result: `Wave ${n} done.\n\n## Deviations from plan\nNone` });
    }
    await chiefReview(state, chief.threadId, { workerThreadId: ids[5] });
    const gate = state.db.prepare("SELECT targets FROM review_gates").get() as { targets: string };
    expect((JSON.parse(gate.targets) as { threadId: string }[]).map((target) => target.threadId)).toEqual([ids[3], ids[4], ids[5]]);
  });
});

// Cutover: a plan persisted as [build, {test: true}] by the build before the review gate. The server never rewrites it: its raw JSON keeps wave 2.
describe("legacy test wave cutover", () => {
  const FORGED = ["--branch", "feature/fix-checkout-totals", "--pr-url", "https://github.com/o/r/pull/7"];

  async function legacyPlan() {
    execFileMock.mockResolvedValue({ stdout: ghHead("feature/fix-checkout-totals"), stderr: "" });
    const state = await setup();
    const chief = await start(state);
    const planner = await newPlanner(state, chief.threadId);
    await report(state, planner.threadId, { state: "ready", result: "Planned.", plan: PLAN_FIXTURE });
    const [build] = JSON.parse(rowOf(state, planner.threadId).plan_waves);
    state.db.prepare("UPDATE managed_threads SET plan_waves=? WHERE thread_id=?").run(JSON.stringify([build, { path: `${build.path}.test`, test: true }]), planner.threadId);
    const opts = ["delegate", "--title", "Fix checkout totals", "--mission", "Do it", "--plan-thread", planner.threadId, "--wave", "1", ...FORGED, "--json"];
    const delegated = JSON.parse((await state.harness.behavior.runCli(opts, CTX(chief.threadId))).stdout!) as { threadId: string };
    return { state, chief, planner, worker: delegated.threadId };
  }

  test("with no row on wave 2 it is absent: nothing pends, the review is not held back, and admission names the review gate", async () => {
    const { state, chief, planner, worker } = await legacyPlan();
    expect(JSON.parse(rowOf(state, planner.threadId).plan_waves)).toHaveLength(2);
    await report(state, worker, { state: "ready", result: "Built totals.\n\n## Deviations from plan\nNone" });
    const next = String((await state.harness.behavior.callAgentTool("chief_roster", {}, CTX(chief.threadId))));
    expect(next).toContain("waves: 1/2 done");
    expect(next).not.toContain("wave: 2");
    await expect(state.harness.behavior.callAgentTool("chief_delegate", { title: "Tests", mission: "Test it", planThreadId: planner.threadId, wave: 2, replaces: worker, kind: "worker" }, CTX(chief.threadId)))
      .rejects.toThrow("Wave 2 is a legacy test wave");
    const review = await chiefReview(state, chief.threadId, { workerThreadId: worker });
    expect(review.created).toBe(true);
  });
});
