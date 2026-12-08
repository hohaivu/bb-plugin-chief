import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import type { HostCommands } from "../src/host/port";
import { createRoleRules } from "../src/core/roleRules";
import { chiefInstructions } from "../src/runtime/host";
import { researcherBrief } from "../src/research/researcher";
import { loadEpicRules } from "../src/plan/epic";
import { helperPrompt, lensSection } from "../src/review/lenses";
import { branchReviewBrief, reviewBrief, reviewContext, reviewerPrompt, type BriefTarget, type ReviewBriefInput } from "../src/review/reviewBrief";
import { advisorBrief, plannerBrief, verdictPreview, workerBrief } from "../src/research/delegationBrief";
import { reportAlert } from "../src/report/reportIntake";
import type { ReportParams } from "../src/types";
import { briefMatrix } from "./briefMatrix";

// Contract (ChiefHost plan wave 5): every host command Chief renders comes from the HostCommands it is given. Structure only: a second
// vocabulary whose every member is `x` must leave no bb command, $BB_ variable or bridge tool prefix in any rendered prompt. No wording is pinned.

const x: HostCommands = {
  spawnHelper: () => "x", wait: () => "x", show: () => "x", tell: () => "x", output: () => "x", stop: () => "x", archive: () => "x", unarchive: () => "x",
  retry: () => "x", envShow: () => "x", clearStorage: () => "x", chief: () => "x", status: () => "x", pluginConfig: () => "x",
  storageDir: "x", threadIdVar: "x", toolPrefix: "x", hostName: "x", cli: "x",
};
const BANNED = ["bb thread", "bb chief", "bb environment", "bb storage", "bb status", "bb plugin", "$BB_", "mcp__bb-bridge__"];
const clean = (name: string, text: string) => { for (const token of BANNED) expect(text, `${name} renders ${token}`).not.toContain(token); };

const PROMPTS = join(import.meta.dirname, "../src/prompts");
const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? files(join(dir, e.name)) : [join(dir, e.name)]);

describe("host commands", () => {
  test("no prompt file names a host command, variable, tool prefix or host name", () => {
    for (const file of files(PROMPTS)) expect(readFileSync(file, "utf8"), file).not.toMatch(/bb [a-z]|\$BB_|mcp__bb-bridge__|\bBB\b/);
  });

  test("every builder rendered with another vocabulary keeps none of the bb one", () => {
    const { roleRules, CHIEF_PROCEDURE } = createRoleRules(x);
    for (const role of ["planner", "advisor", "researcher", "reviewer"] as const) clean(role, roleRules(role, null));
    for (const kind of ["worker", "designer", "spec-writer"]) clean(kind, roleRules("worker", kind));
    clean("procedure", CHIEF_PROCEDURE);

    const c = chiefInstructions(x);
    for (const on of [false, true]) clean("identity", c.identity(on, "P"));
    for (const text of [c.PLANNER_CHIEF_INSTRUCTIONS, c.RESEARCH_LINE, c.RESEARCH_CHIEF_INSTRUCTIONS, c.CORE_RULES, c.ROSTER_CHIEF_INSTRUCTIONS, c.WAIT_CHIEF_INSTRUCTIONS, c.COORDINATOR_INSTRUCTIONS, c.coordinatorSupervises("thr_c"), c.managedHeader("worker", "thr_c"), c.toolSchemaLine(["chief_report"])]) clean("chief", text);

    for (const helperExecution of [{}, { providerId: "p", model: "m" }]) {
      clean("researcher", researcherBrief({ chiefThreadId: "c", question: "q", helperExecution, maxResultLength: 9, commands: x }));
      clean("epic planner", plannerBrief({ title: "t", chiefThreadId: "c", mission: "m", helperExecution, epic: { rules: loadEpicRules()!, maxResultLength: 9 }, commands: x }));
    }
    const reviewer = reviewerPrompt({ subject: "s", chiefThreadId: "c", provenance: [], contextFile: true, reshape: true, commands: x });
    clean("reviewer", reviewer);
    clean("lenses", lensSection([{ id: "a", name: "A", text: "## Scope\n- s\n## Do not report\n- n" }], "/d", {}, x).join("\n"));
    clean("helper", helperPrompt({ targets: "- t", context: "ctx", slice: false, lens: { name: "A", text: "t" }, offered: [{ name: "A" }, { name: "B" }] }));

    const overflowFile = Array.from({ length: 400 }, (_, i) => ({ id: `thr_${"q".repeat(30)}${i}`, kind: "worker", wave: 1, text: "y".repeat(200) }));
    const overflowInline = Array.from({ length: 40 }, (_, i) => ({ id: `thr_${i}`, kind: "worker", wave: 1, text: "y".repeat(200) }));
    let priorWithoutResult = 0;
    for (const [name, input] of briefMatrix()) {
      const brief = { ...input, commands: x };
      clean(name, Object.values(workerBrief(brief)).join("\n"));
      // A branch-backed replacement whose prior report has no result renders the fallback inspect command.
      if (brief.prior && brief.branch) {
        priorWithoutResult += 1;
        clean(`${name} prior without result`, Object.values(workerBrief({ ...brief, prior: { ...brief.prior, result: null } })).join("\n"));
      }
    }
    expect(priorWithoutResult).toBeGreaterThan(0);
    // The docs work list renders only for a Spec Writer: each overflow branch (inline ids, then a file) once.
    const [specName, specInput] = briefMatrix().find(([, input]) => input.kind === "spec-writer")!;
    const [inline, file] = [overflowInline, overflowFile].map((docsWork) => workerBrief({ ...specInput, commands: x, docsWork }).prompt);
    expect(inline).not.toBe(file);
    for (const prompt of [inline!, file!]) clean(`${specName} overflow`, prompt);
    clean("advisor", advisorBrief({ commands: x, title: "t", chiefThreadId: "c", mission: "m", plan: { plannerThreadId: "p", paths: ["/a"], summary: null, reportPath: null } }));
    clean("verdict", verdictPreview({ thread_id: "r", verdict: "v", verdict_path: null, summary: null, result: "r" }, x).join("\n"));

    const target = (id: string): BriefTarget => ({ threadId: id, title: id, prUrl: null, branch: "b", reportSeq: 1, hasResult: true, reportPath: null, head: null,
      earlier: [{ threadId: `${id}e`, kind: null, reportPath: null }] });
    for (const targets of [[target("a")], [target("a"), target("b")]]) {
      const input: ReviewBriefInput = { commands: x, worker: { ...targets[0]!, kind: null, brief: "b", reported: "r" }, targets, wavePaths: ["/p"], chain: [1], contractLines: [],
        recordedLines: [], previous: null, chiefThreadId: "c", sideWriters: [{ threadId: "s", wave: 1, reportPath: null }] };
      clean("review", reviewBrief(input).prompt + reviewContext(input));
    }
    clean("branch review", branchReviewBrief({ branch: "b", pullRequestRef: null, chiefThreadId: "c", commands: x }));
    for (const preview of [false, true]) clean("alert", reportAlert({ commands: x, role: "worker", title: "T", threadId: "t", params: { state: "ready", result: "r", lesson: "l" } as ReportParams,
      action: "Next", recorded: undefined, failList: undefined, verdict: null, verdictPath: null, waveLines: [], inlinePlans: [], preview, lessonId: 1, stamp: null })(null).text);
  });
});
