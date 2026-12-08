import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import * as sdkTesting from "@get-bb/plugin-sdk/testing";
import { disposeAll, execFileMock, setup, start, status } from "./harness";
import { refusal, report, rowOf, tool } from "./flowHelpers";
import { provideSdk } from "./sdk";
import { parseEpic } from "../src/plan/epic";
import { bbCommands } from "../src/host/bb";
import { commandValues, fill } from "../src/prompts";
import { EPIC_ONLY, planOnly } from "../src/core/roles";

provideSdk(sdkTesting);
vi.mock("node:child_process", async () => (await import("./execMock")).childProcessMock());
afterEach(disposeAll);

const EPIC = "# Epic: Sessions\n## Summary\nLog in once. EPIC-ORIGINAL\n## Decisions\n- SQLite\n## Slices\n### S1: Store\nDemo: a row appears\nBlocked by: none\nStore sessions.\n### S2: Login\nDemo: log in\nBlocked by: S1\nLog in.\n## Open questions\n- none\n";
const slice = (id: string, blocked: string, demo = "Demo: d\n") => `### ${id}: t\n${demo}Blocked by: ${blocked}\nbody\n`;
const epicOf = (slices: string) => `# Epic: E\n## Summary\ns\n## Slices\n${slices}`;

describe("parseEpic", () => {
  test("parses title, sections and slices with blockers", () => {
    const epic = parseEpic(EPIC);
    if ("errors" in epic) throw new Error(epic.errors.join());
    expect(epic.title).toBe("Sessions");
    expect(epic.decisions).toBe("- SQLite");
    expect(epic.slices.map((s) => [s.id, s.demo, s.blockedBy])).toEqual([["S1", "a row appears", []], ["S2", "log in", ["S1"]]]);
    expect(epic.slices[0]!.body).toBe("Store sessions.");
  });
  test.each([
    ["no title", EPIC.replace("# Epic: Sessions", "# Sessions")],
    ["no slices", "# Epic: E\n## Slices\n"],
    ["bad heading", epicOf("### Store\nDemo: d\n")],
    ["no demo", epicOf(slice("S1", "none", ""))],
    ["duplicate id", epicOf(slice("S1", "none") + slice("S1", "none"))],
    ["duplicate id split across two Slices sections", epicOf(slice("S1", "none")) + "## Slices\n" + slice("S1", "none")],
    ["unknown blocker", epicOf(slice("S1", "S9"))],
    ["cycle", epicOf(slice("S1", "S2") + slice("S2", "S1"))],
  ])("refuses %s", (_name, text) => {
    expect(parseEpic(text)).toHaveProperty("errors");
  });
});

describe("epic planner", () => {
  type State = Awaited<ReturnType<typeof setup>>;
  const epicFile = (state: State, planner: string) => join(state.storageRoot, planner, "epic.md");
  const artifact = (state: State, planner: string, name: string) => join(state.storageRoot, "chief", "proj_1", planner, name);
  const roleOf = async (state: State, role: string) => (await status(state)).threads.filter((row: { role: string }) => row.role === role).at(-1)?.threadId as string;

  async function epicPlanner(options: Parameters<typeof setup>[0] = {}) {
    const state = await setup({ heavyFiles: true, ...options });
    const chief = await start(state);
    await tool(state, "chief_plan", { title: "Sessions", mission: "Add sessions", mode: "epic" }, chief.threadId);
    const planner = await roleOf(state, "planner");
    await mkdir(join(state.storageRoot, planner), { recursive: true });
    await writeFile(epicFile(state, planner), EPIC);
    return { state, chief: chief.threadId, planner };
  }
  const consult = (state: State, chief: string, planThreadId: string) =>
    tool(state, "chief_consult", { planThreadId, title: "Epic", mission: "Review the epic" }, chief);
  /** Runs the whole review round and the accepted ready report. */
  async function approved(options: Parameters<typeof setup>[0] = {}) {
    const run = await epicPlanner(options);
    await report(run.state, run.planner, { state: "active", result: "Epic drafted", epicReview: true });
    await consult(run.state, run.chief, run.planner);
    await report(run.state, await roleOf(run.state, "advisor"), { state: "ready", result: "Sound.", verdict: "approve" });
    await report(run.state, run.planner, { state: "ready", result: "User approved epic.md" });
    return run;
  }

  // Contract: chief_plan mode epic starts a planner with the Research section and the epic rules, no wave contract, an Epic title and plan_mode epic.
  test("the epic brief carries research and the epic rules, no wave contract, and the Epic title", async () => {
    const { state, planner } = await epicPlanner();
    const rules = await readFile(join(__dirname, "../src/prompts/epic-rules.md"), "utf8");
    const spawn = state.spawned.find((s) => s.pluginMetadata?.role === "planner")!;
    expect(spawn.prompt).toContain(fill(rules.trim(), {}, "epic-rules.md", commandValues(bbCommands)));
    expect(spawn.prompt).toContain("## Research");
    expect(spawn.prompt).not.toContain("## Working contract");
    expect(String(spawn.title)).toMatch(/^Epic · /);
    expect(rowOf(state, planner).role).toBe("planner");
    expect(rowOf(state, planner).plan_mode).toBe("epic");
  });

  test("mode epic with revises is refused", async () => {
    const { state, chief, planner } = await epicPlanner();
    await refusal(tool(state, "chief_plan", { mission: "m", mode: "epic", revises: planner }, chief));
  });

  // Contract: a blocked epic waiting report points Chief at epic.md, the file its fallback round is written to.
  test("a blocked epic waiting report points Chief at epic.md", async () => {
    const { state, chief, planner } = await epicPlanner();
    const path = epicFile(state, planner);
    await report(state, planner, { state: "blocked", blocker: `Planner questions (round 1): ${path}\nQ1 ...`, recommendation: `Recommended answers: ${path} ## Open questions`, waitingOnUser: true, result: "x" });
    const alert = state.sent.filter((message) => message.threadId === chief).map((message) => message.input[0].text as string).at(-1)!;
    expect(alert).toContain("epic.md named on its blocker");
    expect(alert).not.toContain("facts.md");
  });

  // Contract: one advisor round gates the ready report: ready before the advisor is refused; after its verdict it is accepted.
  test("ready is refused before the advisor verdict and accepted after it", async () => {
    const { state, chief, planner } = await epicPlanner();
    await report(state, planner, { state: "active", result: "Epic drafted", epicReview: true });
    expect(rowOf(state, planner).plan_review).toBe("requested");
    expect(await refusal(report(state, planner, { state: "ready", result: "done" }))).toMatch(/advisor|review/i);
    await consult(state, chief, planner);
    expect(rowOf(state, planner).plan_review).toBe("required");
    await report(state, planner, { state: "active", result: "again", epicReview: true });
    expect(rowOf(state, planner).plan_review).toBe("required");
    expect(await readFile(artifact(state, planner, `epic-review-r${rowOf(state, planner).report_seq - 1}.md`), "utf8")).toBe(EPIC);
    expect(await refusal(consult(state, chief, planner))).toBeTruthy();
    const advisor = await roleOf(state, "advisor");
    await report(state, advisor, { state: "ready", result: "Sound.", verdict: "request_changes" });
    expect(rowOf(state, planner).plan_review).toBe("changes");
    expect(await refusal(report(state, planner, { state: "ready", result: "done", plan: "# Plan" }))).toMatch(/not for an epic planner/);
    await report(state, planner, { state: "ready", result: "User approved epic.md" });
    expect(rowOf(state, planner).last_report_state).toBe("ready");
    expect(rowOf(state, planner).plan_review).toBe("changes");
    expect(rowOf(state, planner).plan_waves).toBeNull();
  });

  test("a ready report with an invalid epic.md is refused with the parser errors", async () => {
    const { state, chief, planner } = await epicPlanner();
    await report(state, planner, { state: "active", result: "Epic drafted", epicReview: true });
    await consult(state, chief, planner);
    await report(state, await roleOf(state, "advisor"), { state: "ready", result: "Sound.", verdict: "approve" });
    await writeFile(epicFile(state, planner), epicOf(slice("S1", "S2") + slice("S2", "S1")));
    expect(await refusal(report(state, planner, { state: "ready", result: "done" }))).toMatch(/cycle/);
  });

  test("epicReview is refused from a non-epic planner and from a ready report; a non-epic planner still must send plan", async () => {
    const state = await setup({ heavyFiles: true });
    const chief = await start(state);
    await tool(state, "chief_plan", { mission: "Add sessions" }, chief.threadId);
    const plain = await roleOf(state, "planner");
    await refusal(report(state, plain, { state: "active", result: "x", epicReview: true }));
    expect(rowOf(state, plain).plan_review).toBeNull();
    expect(await refusal(report(state, plain, { state: "ready", result: "x" }))).toMatch(/plan is missing/);
    const run = await epicPlanner();
    await refusal(report(run.state, run.planner, { state: "ready", result: "x", epicReview: true }));
    expect(rowOf(run.state, run.planner).plan_review).toBeNull();
  });

  test("chief_consult needs planThreadId and an epic planner that asked for review", async () => {
    const { state, chief, planner } = await epicPlanner();
    await refusal(tool(state, "chief_consult", { title: "t", mission: "m" }, chief));
    await refusal(consult(state, chief, planner)); // no epicReview yet
    expect((await status(state)).threads.some((row: { role: string }) => row.role === "advisor")).toBe(false);
  });

  // Contract: an epic planner and its advisor never render a plan-chain line; forge init and delegate find no waves.
  test("the epic planner and its advisor never enter the plan chain", async () => {
    const { state, chief, planner } = await epicPlanner();
    await report(state, planner, { state: "active", result: "Epic drafted", epicReview: true });
    expect(state.sent.at(-1).input[0].text as string).toContain(`chief_consult (planThreadId: ${planner})`);
    await consult(state, chief, planner);
    await report(state, await roleOf(state, "advisor"), { state: "ready", result: "Sound.", verdict: "approve" });
    const alert = state.sent.at(-1).input[0].text as string;
    expect(alert).toContain(`chief_continue (threadId: ${planner})`);
    expect(alert).not.toContain("chief_delegate");
    await report(state, planner, { state: "ready", result: "User approved epic.md" });
    const ready = state.sent.at(-1).input[0].text as string;
    expect(ready).toContain(`chief_epic (planThreadId: ${planner})`);
    expect(ready).not.toMatch(/chief_forge_init|chief_delegate/);
    await refusal(tool(state, "chief_delegate", { mission: "m", planThreadId: planner, wave: 1 }, chief));
  });

  // Regression: the epic brief carrying the normal facts.md/wave contract, or a continuation telling the epic planner to send plan.
  test("the epic brief has no facts.md order and its continuation gets the epic reminder", async () => {
    const { state, chief, planner } = await epicPlanner();
    const spawn = state.spawned.find((s) => s.pluginMetadata?.role === "planner")!;
    expect(spawn.prompt).not.toContain("facts.md");
    expect(spawn.pluginMetadata).toMatchObject({ planMode: "epic" });
    await report(state, planner, { state: "active", result: "Epic drafted", epicReview: true });
    await consult(state, chief, planner);
    await report(state, await roleOf(state, "advisor"), { state: "ready", result: "Fix S2.", verdict: "request_changes" });
    await tool(state, "chief_continue", { threadId: planner, instruction: "Fix S2 per the advisor." }, chief);
    const sent = state.sent.filter((message) => message.threadId === planner).at(-1)!.input[0].text as string;
    expect(sent).toContain(EPIC_ONLY);
    expect(sent).not.toContain(planOnly());
  });

  // Regression: chief_plan revises on an epic planner starting a wave-plan revision that would complete the epic as superseded.
  test("an epic planner whose advisor asked for changes cannot be revised", async () => {
    const { state, chief, planner } = await epicPlanner();
    await report(state, planner, { state: "active", result: "Epic drafted", epicReview: true });
    await consult(state, chief, planner);
    await report(state, await roleOf(state, "advisor"), { state: "ready", result: "Fix S2.", verdict: "request_changes" });
    const before = state.spawned.length;
    await expect(tool(state, "chief_plan", { title: "Sessions", mission: "Revise", revises: planner }, chief)).rejects.toThrow(/epic planner/);
    expect(state.spawned).toHaveLength(before);
  });

  // Regression: a requested epic review rendering as "changes requested", and a blocked epic planner missing from Pending.
  test("chief_roster shows a requested epic review as requested and a blocked epic planner's blocker in Pending", async () => {
    const { state, chief, planner } = await epicPlanner();
    await report(state, planner, { state: "active", result: "Epic drafted", epicReview: true });
    const requested = String(await tool(state, "chief_roster", {}, chief));
    expect(requested).toContain("plan review: requested");
    expect(requested).not.toContain("changes requested");
    state.live.set(planner, { ...state.live.get(planner)!, status: "idle" });
    await report(state, planner, { state: "blocked", blocker: "EPIC-BLOCKER no repo access", recommendation: "Grant access" });
    const pending = String(await tool(state, "chief_roster", {}, chief)).split("\n");
    expect(pending.find((line) => line.includes("EPIC-BLOCKER"))).toContain("Blocked:");
  });

  test("chief_epic refuses a non-ready or non-GitHub epic planner", async () => {
    const run = await epicPlanner({ projectPath: "/repo/proj1" });
    expect(await refusal(tool(run.state, "chief_epic", { planThreadId: run.planner }, run.chief))).toMatch(/ready/);
    const done = await approved({ projectPath: "/repo/proj1" });
    execFileMock.mockResolvedValue({ stdout: "https://gitlab.com/o/r.git\n", stderr: "" });
    expect(await refusal(tool(done.state, "chief_epic", { planThreadId: done.planner }, done.chief))).toMatch(/GitHub issues only/);
  });

  // Contract: chief_epic builds from the write-once approved snapshot, not the live file.
  test("chief_epic a rerun uses the approved snapshot after the live epic.md changes", async () => {
    const { state, chief, planner } = await approved();
    await tool(state, "chief_epic", { planThreadId: planner }, chief);
    await writeFile(epicFile(state, planner), EPIC.replace("EPIC-ORIGINAL", "EPIC-EDITED"));
    const out = await tool(state, "chief_epic", { planThreadId: planner }, chief) as string;
    expect(out).toContain("```sh");
    expect(out).toContain("EPIC-ORIGINAL");
    expect(out).not.toContain("EPIC-EDITED");
  });
});
