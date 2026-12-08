import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { fill, prompt } from "../src/prompts";
import { createRoleRules } from "../src/core/roleRules";
import { bbCommands } from "../src/host/bb";
import { chiefInstructions } from "../src/runtime/host";

const { roleRules } = createRoleRules(bbCommands);
import { reviewerPrompt } from "../src/review/reviewBrief";
import { helperPrompt, LENSES, lensSection, loadLenses } from "../src/review/lenses";
import { researcherBrief } from "../src/research/researcher";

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

test("fill takes offered values: an offered key may stay unused, given values stay strict and win on a shared key", () => {
  expect(fill("a {{x}}", {}, "f.md", { x: "1", y: "2" })).toBe("a 1");
  expect(fill("a {{x}}", { x: "given" }, "f.md", { x: "offered" })).toBe("a given");
  expect(() => fill("a {{z}}", {}, "f.md", { x: "1" })).toThrow(/f\.md.*z/);
  expect(() => fill("a {{x}}", { x: "1", w: "2" }, "f.md", { x: "3" })).toThrow(/f\.md.*w/);
  expect(fill("a\n{{x}}\nb", {}, "f.md", { x: "" })).toBe("a\nb");
});

test("prompt without commands throws for a file that uses a command placeholder", () => {
  expect(() => prompt("roles/header.md", { role: "worker", chief: "thr_c" })).toThrow(/roles\/header\.md.*\{\{/);
  expect(prompt("roles/header.md", { role: "worker", chief: "thr_c" }, bbCommands)).not.toContain("{{");
});

test("fill inserts values literally", () => {
  const value = "$& $1 $BB_THREAD_ID `x`";
  expect(fill("<{{x}}>", { x: value }, "f.md")).toBe(`<${value}>`);
  expect(fill("<{{x}}>", {}, "f.md", { x: value })).toBe(`<${value}>`);
  expect(fill("{{x}}{{y}}", { x: "{{y}}" }, "f.md", { y: "$&" })).toBe("{{y}}$&");
});

test("fill handles an own __proto__ key like any other key", () => {
  const own = (value: string) => Object.fromEntries([["__proto__", value]]);
  expect(fill("<{{__proto__}}>", own("$& {{x}}"), "f.md")).toBe("<$& {{x}}>");
  expect(fill("<{{__proto__}}>", {}, "f.md", own("offered"))).toBe("<offered>");
  expect(fill("<{{__proto__}}>", own("given"), "f.md", own("offered"))).toBe("<given>");
  expect(fill("a\n{{__proto__}}\nb", own(""), "f.md")).toBe("a\nb");
  expect(() => fill("{{__proto__}}", {}, "f.md")).toThrow(/f\.md.*__proto__/);
});

test("the Coordinator's relay command is rendered by the vocabulary's tell(id)", () => {
  const tell = (id?: string) => (id ? `x send --to ${id}` : "x send");
  expect(chiefInstructions({ ...bbCommands, tell }).COORDINATOR_INSTRUCTIONS).toContain(`\`${tell("<child id>")}\``);
});

test("a missing required prompt names its source path", () => {
  expect(() => prompt("nope.md")).toThrow("src/prompts/nope.md");
});

test("every role and kind gets filled rules", () => {
  const cases = [["planner"], ["advisor"], ["researcher"], ["reviewer"], ["worker", null], ["worker", "designer"], ["worker", "spec-writer"]] as const;
  for (const [role, kind] of cases) {
    const text = roleRules(role, kind);
    expect(text.trim()).not.toBe("");
    expect(text).not.toContain("{{");
  }
});

test("planRun adds only a trailing chief_log rule for a worker or designer; Spec Writer and other roles ignore it", () => {
  for (const kind of [null, "designer"]) {
    const plain = roleRules("worker", kind), plan = roleRules("worker", kind, true);
    expect(plan.startsWith(`${plain}\n`), String(kind)).toBe(true);
    expect(plan.slice(plain.length + 1)).toContain("`chief_log`");
    expect(plain).not.toContain("`chief_log`");
  }
  expect(roleRules("worker", "spec-writer", true)).toBe(roleRules("worker", "spec-writer"));
  for (const role of ["planner", "advisor", "researcher", "reviewer"] as const) expect(roleRules(role, null, true)).toBe(roleRules(role, null));
});

test("worker and designer rules never mention the heavy slot wrapper", () => {
  for (const kind of [null, "designer"]) for (const planRun of [false, true])
    expect(roleRules("worker", kind, planRun).split("\n").filter((line) => /slot wrapper|chief-heavy/.test(line))).toEqual([]);
});

test("reviewer, helper and Researcher prompts are filled in every case", () => {
  const texts: string[] = [];
  const b = [true, false];
  for (const feature of b) for (const reshape of b) for (const contextFile of b) for (const pinned of b)
    texts.push(reviewerPrompt({ subject: "s", chiefThreadId: null, provenance: [], feature, reshape, contextFile, pinned, commands: bbCommands }));
  const lens = { name: "UX", text: "t" };
  for (const n of [1, 4]) for (const context of ["## Impact slice\n- x", ""]) texts.push(helperPrompt({ targets: "- t", context, slice: context !== "", lens, offered: LENSES.slice(0, n) }));
  for (const n of [1, 4]) texts.push(lensSection(loadLenses().slice(0, n), "/d", {}, bbCommands).join("\n"));
  for (const helperExecution of [{}, { providerId: "codex", model: "m" }])
    texts.push(researcherBrief({ chiefThreadId: "thr_c", question: "q", helperExecution, maxResultLength: 1, commands: bbCommands }));
  for (const text of texts) expect(text).not.toContain("{{");
});
