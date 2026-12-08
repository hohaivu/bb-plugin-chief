import { execFileSync } from "node:child_process";
import { describe, expect, test } from "vitest";
import { forgeInitScript, parsePullRequestRef } from "../src/forge/forge";

describe("forgeInitScript", () => {
  test("slugs a title into a task branch", () => {
    expect(forgeInitScript({ title: 'Fix "checkout" totals & tax' }).branch)
      .toBe("feature/fix-checkout-totals-tax");
  });

  test("keeps titles that differ only in non-Latin letters or past the cut on separate branches", () => {
    const branch = (title: string) => forgeInitScript({ title }).branch;
    expect(branch("Café menu")).toBe("feature/cafe-menu");
    expect(branch("修复结账")).not.toBe(branch("修复登录"));
    expect(branch("修复结账")).toMatch(/^feature\/task-[0-9a-f]{8}$/);
    const long = "Refactor the checkout totals pipeline so every tax rule is applied once";
    expect(branch(`${long} in carts`)).not.toBe(branch(`${long} in orders`));
    expect(branch(`${long} in carts`).length).toBeLessThanOrEqual("feature/".length + 60);
  });

  test("quotes a title the shell would otherwise eat", () => {
    const { script } = forgeInitScript({ title: "Chief's forge; rm -rf /" });
    expect(script).toContain("TITLE='Chief'\\''s forge; rm -rf /'");
    // The generated script is the whole point of the tool: if it does not parse,
    // every delegation's branch is wrong in a way no prompt can fix.
    execFileSync("sh", ["-n"], { input: script });
  });

  test("substitutes an explicit base", () => {
    expect(forgeInitScript({ title: "Stack on the open PR", base: "feature/audit-p2" }).script)
      .toContain("BASE='feature/audit-p2'");
  });
});

describe("parsePullRequestRef", () => {
  test("refuses a reference a forge CLI would read as an option", () => {
    expect(() => parsePullRequestRef("--repo=other/repo")).toThrow();
    expect(parsePullRequestRef("#12").target).toBe("12");
  });
});
