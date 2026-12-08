import { describe, expect, test } from "vitest";
import { briefMatrix } from "./briefMatrix";
import { workerBrief } from "../src/research/delegationBrief";
import { createRoleRules } from "../src/core/roleRules";
import { bbCommands } from "../src/host/bb";

const FOLD = "rebase --no-autostash --onto";
const SYNC = "merge --ff-only";
const BASELINE = "## Spec baseline";
const section = (prompt: string, name: string) => prompt.split("\n## ").find((s) => s.startsWith(`${name}\n`)) ?? "";
const count = (text: string, needle: string) => text.split(needle).length - 1;

describe("Spec Writer start: lane- and state-specific steps render only where they apply", () => {
  const rules = createRoleRules(bbCommands).roleRules("worker", "spec-writer");

  test("its static rules hold no Fold, sync or Baseline steps", () => {
    for (const needle of [FOLD, "Fold base", SYNC, BASELINE]) expect(rules).not.toContain(needle);
  });

  for (const [name, input] of briefMatrix().filter(([, input]) => input.kind === "spec-writer")) {
    test(name, () => {
      const { prompt } = workerBrief(input);
      const side = input.lane === "side";
      expect(section(prompt, "Fold").includes(FOLD)).toBe(side);
      if (side) expect(section(prompt, "Fold")).toContain(`git push origin HEAD:${input.branch}`);
      expect(section(prompt, "Fold").includes("<branch>") || section(prompt, "Fold").includes("{{")).toBe(false);
      expect(count(prompt, FOLD)).toBe(side ? 1 : 0);
      expect(section(prompt, "Git workflow").includes(SYNC)).toBe(!side);
      expect(count(prompt, SYNC)).toBe(side ? 0 : 1);
      if (!side) expect(section(prompt, "Git workflow")).toContain("record `Base commit: <sha>`");
      expect(prompt).not.toContain("Local sync");
      expect(count(prompt, BASELINE)).toBe(input.baseline ? 1 : 0);
      const start = `${rules}\n${prompt}`;
      for (const once of ["`Head commit: <sha>`", "`Base commit: <sha>`", "kind: worker"]) expect(count(start, once)).toBe(1);
      expect(section(prompt, "Read-only context")).not.toContain("## Spec delta");
      expect(section(prompt, "Spec work")).not.toContain("## Open questions`.");
    });
  }
});
