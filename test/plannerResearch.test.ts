import { afterEach, describe, expect, test, vi } from "vitest";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import * as sdkTesting from "@get-bb/plugin-sdk/testing";
import { disposeAll, setup, start, status, PLAN_FIXTURE } from "./harness";
import { type State, ctxOf, report, rowOf, tool } from "./flowHelpers";
import { executionFlags, hasSpawn } from "./spawnLine";
import { provideSdk } from "./sdk";

provideSdk(sdkTesting);
vi.mock("node:child_process", async () => (await import("./execMock")).childProcessMock());
afterEach(disposeAll);

// Contracts: plan-1 (wave 1 of 6) — a fresh planner researches, writes facts.md, and binds its plan to itself.
const ONE_WAVE = [{ body: PLAN_FIXTURE, dependsOn: [] }];

async function fresh(options: Parameters<typeof setup>[0] = {}) {
  const state = await setup({ heavyFiles: true, ...options });
  const chief = (await start(state)).threadId;
  return { state, chief };
}
const plannerSpawn = (state: State) => state.spawned.findLast((args) => args.pluginMetadata?.role === "planner");
async function startPlanner(state: State, chief: string, extra: object = {}) {
  await tool(state, "chief_plan", { title: "Add CSV export", mission: "Plan it", ...extra }, chief);
  return ((await status(state)).threads as { role: string; threadId: string }[]).filter((row) => row.role === "planner").at(-1)!.threadId;
}
const factsFile = (state: State, id: string) => join(state.storageRoot, id, "facts.md");
const snapshotFile = (state: State, id: string, seq: number) => join(state.storageRoot, "chief", "proj_1", id, `facts-approved-r${seq}.md`);
const alertsTo = (state: State, chief: string) => state.sent.filter((message) => message.threadId === chief).map((message) => message.input[0].text as string);

describe("fresh planner launch", () => {
  // Regression: helpers inheriting the planner's model while a Research helper pick is stored.
  test("the Research section's helper spawn carries the Research helper pick", async () => {
    const { state, chief } = await fresh();
    const HELPER = { providerId: "codex", model: "gpt-6-mini", reasoningLevel: "medium" };
    await state.harness.behavior.callRpc("setRoleModel", { hostId: "host_1", role: "research-helper", selection: HELPER } as never);
    await startPlanner(state, chief);
    const prompt = plannerSpawn(state).prompt as string;
    expect(prompt).toContain("## Research");
    expect(prompt.split("\n").find(hasSpawn)).toContain(executionFlags(HELPER));
  });

  // Regression: the planner launched without Chief's mode, or with a mode its provider does not declare.
  test.each([
    ["a provider that declares Chief's mode", { providerId: "claude-code", model: "claude-opus-5" }, "auto"],
    ["a provider that does not declare it", { providerId: "acp-antigravity", model: "gemini-3-pro" }, null],
  ])("%s: the planner spawn mode follows permissionModeFor", async (_name, defaults, mode) => {
    const { state, chief } = await fresh();
    state.setProjectDefaults(defaults);
    await startPlanner(state, chief);
    const spawn = plannerSpawn(state);
    if (mode) expect(spawn).toMatchObject({ permissionMode: mode });
    else expect(spawn).not.toHaveProperty("permissionMode");
    expect(spawn.environment.type).toBe("project-default");
  });

  // Regression: an unverified CLI caller borrowing Chief's elevated mode for its planner.
  test("a planner started from the CLI keeps the project default permission mode", async () => {
    const { state, chief } = await fresh();
    state.setProjectDefaults({ providerId: "claude-code", model: "claude-opus-5" });
    await state.harness.behavior.runCli(["plan", "--title", "Add CSV export", "--mission", "Plan it"], ctxOf(state, chief));
    expect(plannerSpawn(state)).not.toHaveProperty("permissionMode");
  });
});

describe("fresh planner intake", () => {
  test.each([
    ["missing", async (path: string) => rm(path)],
    ["empty", async (path: string) => writeFile(path, "  \n")],
    ["over 40,000 characters", async (path: string) => writeFile(path, "x".repeat(40_001))],
  ])("a ready plan with facts.md %s is refused and changes no row state", async (_name, arrange) => {
    const { state, chief } = await fresh();
    const planner = await startPlanner(state, chief);
    await arrange(factsFile(state, planner));
    const before = rowOf(state, planner);
    await expect(report(state, planner, { state: "ready", result: "One wave.", plan: ONE_WAVE })).rejects.toThrow(/chief_report was not saved: .*facts\.md/);
    expect(rowOf(state, planner)).toEqual(before);
  });

  // Regression: a planner launched before the upgrade (no facts.md order, migrated to research_thread_id '') refused its first ready plan.
  test("a migrated pre-research planner delivers its ready plan without facts.md and stays unbound", async () => {
    const { state, chief } = await fresh();
    const planner = await startPlanner(state, chief);
    state.db.prepare(`UPDATE managed_threads SET research_thread_id='' WHERE thread_id=?`).run(planner);
    await report(state, planner, { state: "active", result: "Planning." }); // any store write reloads the raw UPDATE into the cache
    await rm(factsFile(state, planner), { force: true });
    await report(state, planner, { state: "ready", result: "One wave.", plan: ONE_WAVE });
    expect(rowOf(state, planner)).toMatchObject({ state: "ready", research_thread_id: "", research_report_seq: null });
  });

  test("an accepted ready report binds the planner to itself and writes the snapshot once; a lost snapshot is recreated on the next read", async () => {
    const { state, chief } = await fresh();
    const planner = await startPlanner(state, chief);
    await writeFile(factsFile(state, planner), "## Facts\n- original\n");
    await report(state, planner, { state: "ready", result: "One wave.", plan: ONE_WAVE });
    const row = rowOf(state, planner);
    expect(row).toMatchObject({ research_thread_id: planner, research_report_seq: row.report_seq });
    expect(await readFile(snapshotFile(state, planner, row.report_seq), "utf8")).toBe("## Facts\n- original\n");
    // Write-once: an edited facts.md never replaces the snapshot.
    await writeFile(factsFile(state, planner), "## Facts\n- edited\n");
    await tool(state, "chief_forge_init", { title: "Add CSV export", planThreadId: planner, wave: 1 }, chief);
    expect(await readFile(snapshotFile(state, planner, row.report_seq), "utf8")).toBe("## Facts\n- original\n");
    // Self-heal: a missing snapshot is written once from facts.md.
    await rm(snapshotFile(state, planner, row.report_seq));
    const script = await tool(state, "chief_forge_init", { title: "Add CSV export", planThreadId: planner, wave: 1 }, chief) as string;
    expect(script).toContain(`Fact report: ${snapshotFile(state, planner, row.report_seq)}`);
    expect(await readFile(snapshotFile(state, planner, row.report_seq), "utf8")).toBe("## Facts\n- edited\n");
  });

  // Regression: a self-bound PR or issue body carrying a design block/marker, or publishing the planner's Decision lines (owner answers stay in BB).
  test("a self-bound plan's forge body links its fact report, with no design block, marker or Decision line", async () => {
    const { state, chief } = await fresh();
    const planner = await startPlanner(state, chief);
    await report(state, planner, { state: "ready", result: "One wave.\nDecision: deploy target? → private-host-7", plan: ONE_WAVE });
    const seq = rowOf(state, planner).research_report_seq;
    const script = await tool(state, "chief_forge_init", { title: "Add CSV export", planThreadId: planner, wave: 1 }, chief) as string;
    expect(script).toContain(`Fact report: ${snapshotFile(state, planner, seq)}`);
    expect(script).toContain("One wave.");
    expect(script).not.toContain("private-host-7");
    expect(script).not.toContain("chief-design");
    expect(script).not.toContain("DESIGN_MARKER");
  });

  test("a revision of a self-bound plan reads its facts snapshot, gets no Research section, and keeps the binding", async () => {
    const { state, chief } = await fresh();
    const planner = await startPlanner(state, chief);
    await report(state, planner, { state: "ready", result: "One wave.", plan: ONE_WAVE, complex: true });
    const seq = rowOf(state, planner).research_report_seq;
    await tool(state, "chief_consult", { planThreadId: planner, title: "Plan", mission: "Review this plan" }, chief);
    const advisor = ((await status(state)).threads as { role: string; threadId: string }[]).filter((row) => row.role === "advisor").at(-1)!.threadId;
    await report(state, advisor, { state: "ready", result: "Change it.", verdict: "request_changes" });
    const revision = await startPlanner(state, chief, { revises: planner });
    const prompt = plannerSpawn(state).prompt as string;
    expect(prompt).not.toContain("## Research");
    expect(prompt).toContain(`- Fact report: ${snapshotFile(state, planner, seq)}`);
    expect(prompt).not.toContain("- Design:");
    await rm(factsFile(state, revision));
    await report(state, revision, { state: "ready", result: "One wave.", plan: ONE_WAVE });
    expect(rowOf(state, revision)).toMatchObject({ research_thread_id: planner, research_report_seq: seq });
  });
});

describe("planner waiting on the user", () => {
  test.each(["active", "blocked"])("a %s planner may send waitingOnUser and gets the waiting line", async (reportState) => {
    const { state, chief } = await fresh();
    const planner = await startPlanner(state, chief);
    state.live.set(planner, { ...state.live.get(planner)!, status: reportState === "active" ? "active" : "idle" });
    await report(state, planner, {
      state: reportState, result: "Planning: waiting on the user.", waitingOnUser: true,
      ...(reportState === "blocked" ? { blocker: "Planner questions (round 1): /abs/facts.md", recommendation: "Recommended answers: /abs/facts.md ## Open questions" } : {}),
    });
    expect(rowOf(state, planner).waiting_on_user).toBe(1);
    const alert = alertsTo(state, chief).at(-1)!;
    expect(alert).toContain(`@thread:${planner}`);
    if (reportState === "blocked") expect(alert).toContain("facts.md");
  });

  test("a waiting planner gets no stall alert", async () => {
    const { state, chief } = await fresh();
    await state.harness.behavior.setSettings({ stallMinutes: "1" });
    const planner = await startPlanner(state, chief);
    const t0 = 1_000_000;
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(t0);
    try {
      state.live.set(planner, { ...state.live.get(planner)!, status: "active" });
      await state.harness.behavior.emitThreadEvent("thread.active", { thread: state.live.get(planner)! });
      await report(state, planner, { state: "active", result: "Planning: waiting on the user.", waitingOnUser: true });
      const before = state.sent.length;
      nowSpy.mockReturnValue(t0 + 3 * 60_000);
      await state.supervisorCycle();
      expect(state.sent).toHaveLength(before);
    } finally {
      nowSpy.mockRestore();
    }
  });

  test("chief_roster prints a planner's short Decision lines whole, with no cut pointer", async () => {
    const { state, chief } = await fresh();
    const planner = await startPlanner(state, chief);
    const long = `Decision: ${"which format? ".repeat(15)}→ CSV`;
    await report(state, planner, { state: "ready", result: `Helpers: 2\n${long}\nDecision: Q2 → B\n${"summary ".repeat(50)}`, plan: ONE_WAVE });
    const roster = String(await tool(state, "chief_roster", {}, chief));
    expect(roster).toContain(long);
    expect(roster).toContain("Decision: Q2 → B");
    expect(roster).not.toContain("Decisions cut");
  });

  // Regression: the 6,000-character roster budget silently clipping Decision lines (one oversized, or many short ones).
  test.each([
    ["one oversized decision", [`Decision: ${"x".repeat(6_500)} → A`]],
    ["many short decisions", Array.from({ length: 40 }, (_, i) => `Decision: question ${i} ${"y".repeat(150)} → B`)],
  ])("%s: chief_roster bounds the Decision lines and points to the full report", async (_name, decisions) => {
    const { state, chief } = await fresh();
    const planner = await startPlanner(state, chief);
    await report(state, planner, { state: "ready", result: `Helpers: 2\n${decisions.join("\n")}\nSummary.`, plan: ONE_WAVE });
    const roster = String(await tool(state, "chief_roster", {}, chief));
    const cut = roster.split("\n").find((line) => line.includes("Decisions cut"));
    expect(cut).toContain(rowOf(state, planner).report_path);
    expect(await readFile(rowOf(state, planner).report_path, "utf8")).toContain(decisions.at(-1)!);
  });
});
