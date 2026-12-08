import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

// Regression: forge init viewing or rewriting the body of a pull request it reuses (runs the real script against a fake `gh`).
test("a reused pull request is never viewed or edited", () => {
  const dir = mkdtempSync(join(tmpdir(), "forge-reuse-"));
  const bin = join(dir, "bin");
  const repo = join(dir, "repo");
  mkdirSync(bin);
  mkdirSync(repo);
  const PR = "https://github.example/org/repo/pull/7";
  writeFileSync(join(bin, "gh"), `#!/bin/sh
echo "$*" >> "${dir}/calls"
case "$1 $2" in
  "issue create") echo https://github.example/org/repo/issues/1 ;;
  "pr list") echo "${PR}" ;;
esac
`, { mode: 0o755 });
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, env });
  git("init", "-q", "-b", "main");
  git("commit", "-q", "--allow-empty", "-m", "init");
  git("remote", "add", "origin", "https://github.example/org/repo.git");
  const out = execFileSync("sh", ["-c", forgeInitScript({ title: "Wave 1", base: "main", body: "Plan block" }).script], { cwd: repo, env }).toString();
  const calls = existsSync(join(dir, "calls")) ? readFileSync(join(dir, "calls"), "utf8").split("\n") : [];
  expect(out).toContain(`pr_url=${PR}`);
  expect(calls.filter((call) => call.startsWith("pr view") || call.startsWith("pr edit") || call.startsWith("pr create"))).toEqual([]);
});

describe("parsePullRequestRef", () => {
  test("refuses a reference a forge CLI would read as an option", () => {
    expect(() => parsePullRequestRef("--repo=other/repo")).toThrow();
    expect(parsePullRequestRef("#12").target).toBe("12");
  });
});
