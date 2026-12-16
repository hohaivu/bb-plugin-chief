import { describe, expect, test } from "vitest";
import { prompt } from "../src/prompts";
import { simplifyWaves, type PlanWave } from "../src/plan/waveSchedule";

// Contract (docs/specs/plan-chains.md, Simplify Pass Wave): simplifyWaves returns one pass per chain with 2+ non-design waves, on that chain's tip,
// in ascending tip order, carrying only that chain's contracts; [] when no chain qualifies.
// Regression: a pass on a 1-wave chain, a multi-wave chain left without one, a pass on a design wave, or another chain's contracts copied in.

type W = Pick<PlanWave, "dependsOn" | "stackOn" | "design" | "contracts">;
const BASE = "origin/HEAD";
const w = (n: number, extra: Partial<W> = {}): W => ({ contracts: `- C${n}`, ...extra });
/** The old single-pass output for a plan whose one multi-wave chain ends at the highest tip, rebuilt from the template: what intake stored before per-chain passes. */
const oldPass = (tip: number, contracts: string) => {
  const body = prompt("roles/simplify-wave.md", { base: BASE, contracts });
  const heading = "\n## Contracts to verify\n";
  return { body, contracts: body.slice(body.indexOf(heading) + heading.length).trim(), dependsOn: [tip], feature: false, reshape: false };
};

describe("simplifyWaves", () => {
  test("two 1-wave chains get no pass", () => {
    expect(simplifyWaves([w(1, { dependsOn: [] }), w(2, { dependsOn: [] })], BASE)).toEqual([]);
  });

  test("chains [1,2] and [3] give one pass on 2 with only waves 1 and 2's contracts", () => {
    const [pass, ...rest] = simplifyWaves([w(1, { dependsOn: [] }), w(2, { dependsOn: [1] }), w(3, { dependsOn: [] })], BASE);
    expect(rest).toEqual([]);
    expect(pass!.dependsOn).toEqual([2]);
    expect(pass!.contracts).toContain("- C1");
    expect(pass!.contracts).toContain("- C2");
    expect(pass!.contracts).not.toContain("- C3");
  });

  test("chains [1,2] and [3,4] give two passes, [2] then [4], each with its own chain's contracts", () => {
    const passes = simplifyWaves([w(1, { dependsOn: [] }), w(2, { dependsOn: [1] }), w(3, { dependsOn: [] }), w(4, { dependsOn: [3] })], BASE);
    expect(passes.map((pass) => pass.dependsOn)).toEqual([[2], [4]]);
    expect(passes[0]!.contracts).toContain("- C2");
    expect(passes[0]!.contracts).not.toMatch(/- C[34]/);
    expect(passes[1]!.contracts).toContain("- C3");
    expect(passes[1]!.contracts).toContain("- C4");
    expect(passes[1]!.contracts).not.toMatch(/- C[12]/);
  });

  test("a legacy plan of 3 waves with no dependsOn gives the old single pass on wave 3", () => {
    expect(simplifyWaves([w(1), w(2), w(3)], BASE)).toEqual([oldPass(3, "- C1\n- C2\n- C3")]);
  });

  test("a horizontal plan gives the old single pass on the integrate tip", () => {
    const horizontal = [w(1, { dependsOn: [] }), w(2, { dependsOn: [], stackOn: 1 }), w(3, { dependsOn: [], stackOn: 1 }), w(4, { dependsOn: [2] })];
    expect(simplifyWaves(horizontal, BASE)).toEqual([oldPass(4, "- C2\n- C4")]);
  });

  test("a design wave does not count toward the 2", () => {
    expect(simplifyWaves([w(1, { dependsOn: [], design: true }), w(2, { dependsOn: [1] })], BASE)).toEqual([]);
    const [pass] = simplifyWaves([w(1, { dependsOn: [], design: true }), w(2, { dependsOn: [1] }), w(3, { dependsOn: [2] })], BASE);
    expect(pass!.dependsOn).toEqual([3]);
    expect(pass!.contracts).not.toContain("- C1");
  });
});
