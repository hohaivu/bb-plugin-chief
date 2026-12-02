import { afterEach, expect, test, vi } from "vitest";
import * as sdkTesting from "@get-bb/plugin-sdk/testing";
import { helperPrompt, LENSES, lensSection, loadLenses } from "../src/review/lenses";
import { disposals, headOf, pr, world } from "./reviewWorld";
import { FINDING_MESSAGE_MAX, MAX_FINDINGS } from "../src/reportLimits";
import { bbCommands } from "../src/host/bb";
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

const spawnLines = (lines: string[]) => lines.filter((line) => line.startsWith("bb thread spawn"));

test("loadLenses returns the four lenses with text, in LENSES order", () => {
  const lenses = loadLenses();
  expect(lenses.map(({ id, name }) => ({ id, name }))).toEqual(LENSES.map(({ id, name }) => ({ id, name })));
  for (const lens of lenses) expect(lens.text.trim()).not.toBe("");
});

test("a lens file that cannot be read leaves only that lens out", () => {
  unreadable.suffixes = ["security.md"];
  expect(loadLenses().map((lens) => lens.id)).toEqual(LENSES.filter((lens) => lens.id !== "security").map((lens) => lens.id));
});

test("helperPrompt holds the reviewer prompt and the lens text verbatim, and the context only when given", () => {
  const lens = { name: "Edge Cases", text: "## Scope\n- lens body" };
  const withContext = helperPrompt("PROMPT\nline two", "CONTEXT body", lens);
  for (const part of ["PROMPT\nline two", lens.text, "CONTEXT body"]) expect(withContext).toContain(part);
  expect(withContext.endsWith(`${lens.text}\n\n## review-context.md\nCONTEXT body`)).toBe(true);
  const without = helperPrompt("PROMPT\nline two", null, lens);
  expect(without.endsWith(`## Lens: ${lens.name}\n${lens.text}`)).toBe(true);
  expect(without).not.toContain("## review-context.md");
});

test("lensSection has one spawn line per offered lens and none for no lens", () => {
  expect(spawnLines(lensSection([LENSES[0], LENSES[3]], "/abs/dir", {}, bbCommands))).toHaveLength(2);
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
  expect(prompt.split("\n").filter((line) => line.startsWith("bb thread spawn"))).toEqual([]);
});

// Contract: a helper message valid at the intake limit can grow past it when the branch prefix is added, so the final check
// against the intake's own limit comes after the aggregation (prefix and folding) line, not only at helper validation.
test("lensSection checks final findings against the intake message limit after aggregation", () => {
  const lines = lensSection([LENSES[0]], "/abs/dir", {}, bbCommands);
  const limit = String(FINDING_MESSAGE_MAX);
  const atLimit = lines.flatMap((line, index) => (line.includes(`1-${limit}`) ? [index] : []));
  const lastCap = lines.findLastIndex((line) => line.includes(String(MAX_FINDINGS)));
  expect(atLimit.length).toBeGreaterThanOrEqual(2);
  expect(atLimit.at(-1)).toBeGreaterThan(lastCap);
});
