import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import * as sdkTesting from "@get-bb/plugin-sdk/testing";
import { disposeAll, execFileMock, setup, start, status } from "./harness";
import { refusal, report, rowOf, tool } from "./flowHelpers";
import { provideSdk } from "./sdk";
import { parseEpic } from "../src/architect/epic";
import { bbCommands } from "../src/host/bb";
import { commandValues, fill } from "../src/prompts";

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

describe("epic Architect", () => {
  type State = Awaited<ReturnType<typeof setup>>;
  const epicFile = (state: State, architect: string) => join(state.storageRoot, architect, "epic.md");
  const artifact = (state: State, architect: string, name: string) => join(state.storageRoot, "chief", "proj_1", architect, name);
  const roleOf = async (state: State, role: string) => (await status(state)).threads.filter((row: { role: string }) => row.role === role).at(-1)?.threadId as string;

  async function epicArchitect(options: Parameters<typeof setup>[0] = {}) {
    const state = await setup({ heavyFiles: true, ...options });
    const chief = await start(state);
    await state.harness.behavior.callAgentTool("chief_architect", { question: "Add sessions", mode: "epic" }, { threadId: chief.threadId, projectId: "proj_1" });
    const architect = await roleOf(state, "architect");
    await mkdir(join(state.storageRoot, architect), { recursive: true });
    await writeFile(epicFile(state, architect), EPIC);
    return { state, chief: chief.threadId, architect };
  }
  const consult = (state: State, chief: string, architectThreadId: string) =>
    tool(state, "chief_consult", { architectThreadId, title: "Epic", mission: "Review the epic" }, chief);
  /** Runs the whole review round and the accepted ready report. */
  async function approved(options: Parameters<typeof setup>[0] = {}) {
    const run = await epicArchitect(options);
    await report(run.state, run.architect, { state: "active", result: "Epic drafted", epicReview: true });
    await consult(run.state, run.chief, run.architect);
    await report(run.state, await roleOf(run.state, "advisor"), { state: "ready", result: "Sound.", verdict: "approve" });
    await report(run.state, run.architect, { state: "ready", result: "User approved epic.md" });
    return run;
  }

  // Contract: epic mode briefs the Architect with the epic rules; the default mode does not.
  test("the epic brief carries the epic rules and the Epic title; the default brief does not", async () => {
    const { state } = await epicArchitect();
    const rules = await readFile(join(__dirname, "../src/prompts/epic-rules.md"), "utf8");
    const epicSpawn = state.spawned.find((s) => s.pluginMetadata?.role === "architect")!;
    expect(epicSpawn.prompt).toContain(fill(rules.trim(), {}, "epic-rules.md", commandValues(bbCommands)));
    expect(String(epicSpawn.title)).toMatch(/^Epic · /);
    const plain = await setup({ heavyFiles: true });
    const chief = await start(plain);
    await plain.harness.behavior.callAgentTool("chief_architect", { question: "Add sessions" }, { threadId: chief.threadId, projectId: "proj_1" });
    const spawn = plain.spawned.find((s) => s.pluginMetadata?.role === "architect")!;
    expect(spawn.prompt).not.toContain("## epic.md template");
    expect(String(spawn.title)).not.toMatch(/^Epic · /);
  });

  // Contract: a blocked epic discussion sends Chief to epic.md, the file its fallback round is written to.
  test("a blocked epic waiting report points Chief at epic.md", async () => {
    const { state, chief, architect } = await epicArchitect();
    const path = epicFile(state, architect);
    await report(state, architect, { state: "blocked", blocker: `Design questions (round 1): ${path}\nQ1 ...`, recommendation: `Recommended answers: ${path} ## Open questions`, waitingOnUser: true, result: "x" });
    const alert = state.sent.filter((message) => message.threadId === chief).map((message) => message.input[0].text as string).at(-1)!;
    expect(alert).toContain("epic.md named on its blocker");
    expect(alert).not.toContain("design.md");
  });

  // Contract: one advisor round gates the ready report: ready before the advisor is refused; after its verdict it is accepted.
  test("ready is refused before the advisor verdict and accepted after it", async () => {
    const { state, chief, architect } = await epicArchitect();
    await report(state, architect, { state: "active", result: "Epic drafted", epicReview: true });
    expect(rowOf(state, architect).plan_review).toBe("requested");
    expect(await refusal(report(state, architect, { state: "ready", result: "done" }))).toMatch(/advisor|review/i);
    await consult(state, chief, architect);
    expect(rowOf(state, architect).plan_review).toBe("required");
    expect(await readFile(artifact(state, architect, `epic-review-r${rowOf(state, architect).report_seq}.md`), "utf8")).toBe(EPIC);
    expect(await refusal(consult(state, chief, architect))).toBeTruthy();
    const advisor = await roleOf(state, "advisor");
    await report(state, advisor, { state: "ready", result: "Sound.", verdict: "request_changes" });
    expect(rowOf(state, architect).plan_review).toBe("changes");
    await report(state, architect, { state: "ready", result: "User approved epic.md" });
    expect(rowOf(state, architect).last_report_state).toBe("ready");
    expect(rowOf(state, architect).plan_review).toBe("changes");
  });

  test("a ready report with an invalid epic.md is refused with the parser errors", async () => {
    const { state, chief, architect } = await epicArchitect();
    await report(state, architect, { state: "active", result: "Epic drafted", epicReview: true });
    await consult(state, chief, architect);
    await report(state, await roleOf(state, "advisor"), { state: "ready", result: "Sound.", verdict: "approve" });
    await writeFile(epicFile(state, architect), epicOf(slice("S1", "S2") + slice("S2", "S1")));
    expect(await refusal(report(state, architect, { state: "ready", result: "done" }))).toMatch(/cycle/);
  });

  test("epicReview is refused from a non-epic Architect and from a ready report", async () => {
    const state = await setup({ heavyFiles: true });
    const chief = await start(state);
    await state.harness.behavior.callAgentTool("chief_architect", { question: "Add sessions" }, { threadId: chief.threadId, projectId: "proj_1" });
    const plain = await roleOf(state, "architect");
    await refusal(report(state, plain, { state: "active", result: "x", epicReview: true }));
    expect(rowOf(state, plain).plan_review).toBeNull();
    const run = await epicArchitect();
    await refusal(report(run.state, run.architect, { state: "ready", result: "x", epicReview: true }));
    expect(rowOf(run.state, run.architect).plan_review).toBeNull();
  });

  test("chief_consult needs exactly one target and an epic Architect that asked for review", async () => {
    const { state, chief, architect } = await epicArchitect();
    await refusal(tool(state, "chief_consult", { title: "t", mission: "m" }, chief));
    await refusal(tool(state, "chief_consult", { title: "t", mission: "m", planThreadId: architect, architectThreadId: architect }, chief));
    await refusal(consult(state, chief, architect)); // no epicReview yet
    expect((await status(state)).threads.some((row: { role: string }) => row.role === "advisor")).toBe(false);
  });

  test("the advisor of an Architect never enters the plan chain", async () => {
    const { state, chief, architect } = await epicArchitect();
    await report(state, architect, { state: "active", result: "Epic drafted", epicReview: true });
    await consult(state, chief, architect);
    await report(state, await roleOf(state, "advisor"), { state: "ready", result: "Sound.", verdict: "approve" });
    const alert = state.sent.at(-1).input[0].text as string;
    expect(alert).toContain(`chief_continue (threadId: ${architect})`);
    expect(alert).not.toContain("chief_delegate");
  });

  test("chief_epic refuses a non-ready or non-GitHub Architect", async () => {
    const run = await epicArchitect({ projectPath: "/repo/proj1" });
    expect(await refusal(tool(run.state, "chief_epic", { architectThreadId: run.architect }, run.chief))).toMatch(/ready/);
    const done = await approved({ projectPath: "/repo/proj1" });
    execFileMock.mockResolvedValue({ stdout: "https://gitlab.com/o/r.git\n", stderr: "" });
    expect(await refusal(tool(done.state, "chief_epic", { architectThreadId: done.architect }, done.chief))).toMatch(/GitHub issues only/);
  });

  // Contract: chief_epic builds from the write-once approved snapshot, not the live file.
  test("chief_epic a rerun uses the approved snapshot after the live epic.md changes", async () => {
    const { state, chief, architect } = await approved();
    await tool(state, "chief_epic", { architectThreadId: architect }, chief);
    await writeFile(epicFile(state, architect), EPIC.replace("EPIC-ORIGINAL", "EPIC-EDITED"));
    const out = await tool(state, "chief_epic", { architectThreadId: architect }, chief) as string;
    expect(out).toContain("```sh");
    expect(out).toContain("EPIC-ORIGINAL");
    expect(out).not.toContain("EPIC-EDITED");
  });
});
