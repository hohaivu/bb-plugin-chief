import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { fill, prompt } from "../src/prompts";
import { chiefProcedure, roleRules } from "../src/core/roleRules";
import { reviewerPrompt } from "../src/review/reviewBrief";
import { helperPrompt, LENSES, lensSection } from "../src/review/lenses";
import { architectBrief } from "../src/architect/architect";

const dir = join(__dirname, "../src/prompts");

test("every prompt file has text", () => {
  const files = readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile());
  expect(files.length).toBeGreaterThan(0);
  for (const f of files) expect(readFileSync(join(f.parentPath, f.name), "utf8").trim(), f.name).not.toBe("");
});

test("fill is strict in both directions and names the file", () => {
  expect(() => fill("a {{x}}", {}, "f.md")).toThrow(/f\.md.*x/);
  expect(() => fill("a", { x: "1" }, "f.md")).toThrow(/f\.md.*x/);
  expect(() => fill("{{constructor}}", {}, "f.md")).toThrow(/f\.md.*constructor/);
});

test("fill drops a whole-line empty placeholder and keeps an inline empty one", () => {
  expect(fill("a\n{{x}}\nb", { x: "" }, "f.md")).toBe("a\nb");
  expect(fill("a {{x}} b", { x: "" }, "f.md")).toBe("a  b");
  expect(fill("a\n{{x}}", { x: "" }, "f.md")).toBe("a");
  expect(fill("{{x}}\nb", { x: "" }, "f.md")).toBe("b");
  expect(fill("a\n\n{{x}}\nb", { x: "" }, "f.md")).toBe("a\n\nb");
  expect(fill("{{x}}\n{{x}}\nbody", { x: "" }, "f.md")).toBe("body");
});

test("fill inserts values literally", () => {
  const value = "$& $1 $BB_THREAD_ID `x`";
  expect(fill("<{{x}}>", { x: value }, "f.md")).toBe(`<${value}>`);
});

test("a missing required prompt names its source path", () => {
  expect(() => prompt("nope.md")).toThrow("src/prompts/nope.md");
});

test("every role and kind gets filled rules", () => {
  const cases = [["planner"], ["advisor"], ["architect"], ["reviewer"], ["worker", null], ["worker", "designer"], ["worker", "spec-writer"]] as const;
  for (const [role, kind] of cases) {
    const text = roleRules(role, kind);
    expect(text.trim()).not.toBe("");
    expect(text).not.toContain("{{");
  }
});

test("the Chief procedure is filled with and without planning, leaving no gap where a line was dropped", () => {
  for (const planning of [true, false]) {
    const text = chiefProcedure(planning);
    expect(text).not.toContain("{{");
    expect(text).not.toMatch(/^- .*\n\n- /m);
  }
});

test("reviewer, helper and Architect prompts are filled in every case", () => {
  const texts: string[] = [];
  const b = [true, false];
  for (const feature of b) for (const reshape of b) for (const contextFile of b) for (const pinned of b)
    texts.push(reviewerPrompt({ subject: "s", chiefThreadId: null, provenance: [], feature, reshape, contextFile, pinned }));
  const lens = { name: "UX", text: "t" };
  texts.push(helperPrompt("r", "ctx", lens), helperPrompt("r", null, lens));
  for (const n of [1, 4]) texts.push(lensSection(LENSES.slice(0, n), "/d", {}).join("\n"));
  for (const helperExecution of [{}, { providerId: "codex", model: "m" }]) for (const epicRules of [undefined, "rules"])
    texts.push(architectBrief({ chiefThreadId: "thr_c", question: "q", helperExecution, maxResultLength: 1, epicRules }));
  for (const text of texts) expect(text).not.toContain("{{");
});
