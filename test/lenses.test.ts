import { afterEach, describe, expect, test, vi } from "vitest";
import * as sdkTesting from "@get-bb/plugin-sdk/testing";
import { helperPrompt, LENSES, lensPicks, lensSection, loadLenses } from "../src/review/lenses";
import { EVIDENCE_RULES, GUIDELINE_RULE, reviewBrief, SLICE_RULE, type ReviewBriefInput } from "../src/review/reviewBrief";
import { disposals, headOf, pr, world } from "./reviewWorld";
import { FINDING_MESSAGE_MAX, MAX_FINDINGS } from "../src/reportLimits";
import { bbCommands } from "../src/host/bb";
import { isSpawnLine } from "./spawnLine";
import { provideSdk } from "./sdk";

provideSdk(sdkTesting);
vi.mock("node:child_process", async (importOriginal) => (await import("./execMock")).builderPassMock(await importOriginal()));
// The lens files whose reads fail, by suffix; empty reads every file.
const unreadable = vi.hoisted(() => ({ suffixes: [] as string[] }));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const readFileSync = ((path: unknown, ...rest: unknown[]) => {
    if (unreadable.suffixes.some((suffix) => String(path).endsWith(suffix))) throw new Error("ENOENT");
    return (actual.readFileSync as (...args: unknown[]) => unknown)(path, ...rest);
  }) as typeof actual.readFileSync;
  return { ...actual, default: { ...actual, readFileSync }, readFileSync };
});
afterEach(async () => {
  unreadable.suffixes = [];
  while (disposals.length) await disposals.pop()!();
});

const PR = "https://github.com/o/r/pull/7";
const spawnLines = (lines: string[]) => lines.filter(isSpawnLine);

test("loadLenses returns the four lenses with text, in LENSES order", () => {
  const lenses = loadLenses();
  expect(lenses.map(({ id, name }) => ({ id, name }))).toEqual(LENSES.map(({ id, name }) => ({ id, name })));
  for (const lens of lenses) expect(lens.text.trim()).not.toBe("");
});

test("a lens file that cannot be read leaves only that lens out", () => {
  unreadable.suffixes = ["security.md"];
  expect(loadLenses().map((lens) => lens.id)).toEqual(LENSES.filter((lens) => lens.id !== "security").map((lens) => lens.id));
});

test("a helper file is lens-only: no reviewer prompt or reviewer-only section, and the shared rules from one source", () => {
  const target = { threadId: "thr_a", title: "Task", prUrl: PR, branch: "feature/a", reportSeq: 1, hasResult: true, reportPath: "/r/a.md", head: { branch: "feature/a", sha: "b".repeat(40), base: "main" } };
  const input: ReviewBriefInput = {
    worker: { ...target, kind: null, brief: "WORKER BRIEF BODY", reported: "Done" }, targets: [target], wavePaths: ["/w/plan-1.md"], chain: [1],
    contractLines: ["- Totals stay non-negative"], specWaves: [1], writers: [{ threadId: "thr_s", reportPath: null }], recordedLines: ["- npm test"],
    previous: { threadId: "thr_prev", preview: ["PREVIOUS VERDICT"], recommendation: null }, chiefThreadId: "thr_c", contextPath: "/ctx/review-context.md", commands: bbCommands,
    impactSlices: [{ threadId: "thr_a", branch: "feature/a", lines: ["src/x.ts:3 caller"], entries: 1, guidelines: ["AGENTS.md"] }],
  };
  const brief = reviewBrief(input);
  // The pinned fetch names the base too: the diff runs against origin/<base>.
  expect(brief.prompt).toContain(`git fetch origin main feature/a && git checkout --detach ${"b".repeat(40)}`);
  expect(reviewBrief({ ...input, targets: [target, { ...target, threadId: "thr_b" }] }).prompt).toContain("git fetch origin main feature/a && ");
  const noPr = { ...target, prUrl: null };
  expect(reviewBrief({ ...input, worker: { ...input.worker, prUrl: null }, targets: [noPr] }).prompt).toContain(`git fetch origin main feature/a && git checkout --detach ${"b".repeat(40)}`);
  const lens = loadLenses()[0]!;
  const file = helperPrompt({ targets: brief.targets, context: brief.helperContext, slice: brief.helperSlice, lens, offered: loadLenses() });
  // Every reviewer-prompt line outside the shared parts (spec gate, contracts, native design, docs ownership, …) stays out of the helper.
  const shared = [EVIDENCE_RULES, GUIDELINE_RULE, SLICE_RULE, brief.targets].join("\n");
  const reviewerOnly = brief.prompt.split("\n").filter((line) => line.trim().length > 20 && !shared.includes(line));
  expect(reviewerOnly.length).toBeGreaterThan(10);
  for (const line of reviewerOnly) expect(file).not.toContain(line);
  // Unpinned, the reviewer context carries the worker brief and report; the helper still does not.
  const unpinned = reviewBrief({ ...input, worker: { ...input.worker, head: null }, targets: [{ ...target, head: null }] });
  expect(unpinned.context).toContain("WORKER BRIEF BODY");
  const loose = helperPrompt({ targets: unpinned.targets, context: unpinned.helperContext, slice: unpinned.helperSlice, lens, offered: [lens] });
  for (const part of ["WORKER BRIEF BODY", "PREVIOUS VERDICT", input.contractLines[0]!]) expect(loose).not.toContain(part);
  for (const part of brief.context.split("\n\n").filter((section) => !brief.helperContext.includes(section))) expect(file).not.toContain(part);
  const at = [EVIDENCE_RULES, brief.targets, `## Lens: ${lens.name}\n${lens.text}`, GUIDELINE_RULE, SLICE_RULE, brief.helperContext].map((part) => file.indexOf(part));
  expect(at.every((index) => index > 0)).toBe(true);
  expect(at).toEqual([...at].sort((a, b) => a - b));
  expect(brief.helperContext).toContain("## Impact slice");
  expect(brief.helperContext).not.toContain(SLICE_RULE);
  expect(brief.prompt).toContain(EVIDENCE_RULES);
  expect(brief.targets).toContain(PR);
  expect(brief.targets).not.toContain("git fetch");
  // no slice or guideline sections: no context block and no slice rule
  const bare = reviewBrief({ ...input, impactSlices: undefined });
  expect(bare.helperContext).toBe("");
  expect(helperPrompt({ targets: bare.targets, context: "", slice: false, lens, offered: [lens] }).endsWith(GUIDELINE_RULE)).toBe(true);
});

test("lensSection has one spawn line per offered lens and none for no lens", () => {
  expect(spawnLines(lensSection([loadLenses()[0]!, loadLenses()[3]!], "/abs/dir", {}, bbCommands))).toHaveLength(2);
  expect(spawnLines(lensSection([], "/abs/dir", {}, bbCommands))).toEqual([]);
});

// Contract: with no lens file readable, a first gate review is the plain reviewer launch: the prompt has no helper section and only review-context.md is written.
test("no readable lens file: a first gate review writes only review-context.md and launches the plain prompt", async () => {
  unreadable.suffixes = LENSES.map((lens) => `/${lens.id}.md`);
  const w = world({ heads: { [pr(1)]: headOf("feature/one") } });
  w.worker("W1", { prUrl: pr(1), branch: "feature/one" });

  await w.review.startReview(w.chief, "W1");

  expect(w.host.writeArtifact.mock.calls.map(([, , name]) => name.split("/").at(-1))).toEqual(["review-context.md"]);
  const prompt: string = w.reviewerLaunch()!.args.prompt;
  expect(prompt).not.toContain("## Review helpers");
  expect(prompt.split("\n").filter(isSpawnLine)).toEqual([]);
});

// Contract: a helper message valid at the intake limit can grow past it when the branch prefix is added, so the final check
// against the intake's own limit comes after the aggregation (prefix and folding) line, not only at helper validation.
test("lensSection checks final findings against the intake message limit after aggregation", () => {
  const lines = lensSection([loadLenses()[0]!], "/abs/dir", {}, bbCommands);
  const limit = String(FINDING_MESSAGE_MAX);
  const atLimit = lines.flatMap((line, index) => (line.includes(`1-${limit}`) ? [index] : []));
  const lastCap = lines.findLastIndex((line) => line.includes(String(MAX_FINDINGS)));
  expect(atLimit.length).toBeGreaterThanOrEqual(2);
  expect(atLimit.at(-1)).toBeGreaterThan(lastCap);
});

// Contract: the reviewer's helper section shows each offered lens's Scope and Do not report bullets, read from the lens file.
test("lensSection renders one Scope / Not counted line per lens from its file", () => {
  const lenses = loadLenses();
  const lines = lensSection(lenses, "/abs/dir", {}, bbCommands);
  const section = (text: string, heading: string) => text.split(`## ${heading}\n`)[1]!.split("\n## ")[0]!.split("\n").filter((line) => line.startsWith("- ")).map((line) => line.slice(2).replace(/\.$/, ""));
  for (const lens of lenses) {
    const line = lines.find((entry) => entry.startsWith(`- ${lens.name}: Scope: `));
    expect(line).toBeDefined();
    for (const bullet of [...section(lens.text, "Scope"), ...section(lens.text, "Do not report")]) expect(line).toContain(bullet);
  }
  for (const lens of lenses) expect(lens.text.match(/^## .*/gm)).toEqual(["## Scope", "## Check", "## Owned by others", "## Do not report"]);
});

describe("lensPicks", () => {
  test.each([
    { name: "no Lenses line", result: "Ships.\nSecurity: helper", picks: null },
    { name: "none", result: "Lenses: none: docs only", picks: { helper: [], reviewer: [] } },
    { name: "mixed, LENSES order", result: "Lenses:\n  Security: helper, a.ts:1\nUX: reviewer\nEdge Cases: helper", picks: { helper: ["edge-cases", "security"], reviewer: ["ux"] } },
    { name: "unknown name ignored", result: "Lenses:\nPerf: helper\nCode Simplicity: reviewer", picks: { helper: [], reviewer: ["simplicity"] } },
    { name: "duplicate counted once", result: "Lenses:\nUX: helper\nUX: reviewer", picks: { helper: ["ux"], reviewer: [] } },
    { name: "dash bullet", result: "Lenses: UX\n- UX: helper (a.ts:1)", picks: { helper: ["ux"], reviewer: [] } },
    { name: "star bullet", result: "Lenses: UX\n* UX: helper (a.ts:1)", picks: { helper: ["ux"], reviewer: [] } },
    { name: "bold name", result: "Lenses: UX\n**UX**: helper (a.ts:1)", picks: { helper: ["ux"], reviewer: [] } },
    { name: "bulleted bold Lenses line", result: "- **Lenses:** UX: picked\n- **UX**: helper (a.ts:1)", picks: { helper: ["ux"], reviewer: [] } },
  ])("$name", ({ result, picks }) => {
    expect(lensPicks(result)).toEqual(picks);
  });
});
