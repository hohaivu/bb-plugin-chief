import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { epicScript } from "../src/forge/forge";
import { parseEpic, type Epic } from "../src/architect/epic";

const epic = parseEpic("# Epic: Sessions\n## Summary\ns\n## Slices\n### S1: Store\nDemo: d\nBlocked by: none\nb\n### S2: Login\nDemo: d\nBlocked by: S1\nb\n") as Epic;

// Contract: one issue per epic and slice, one sub_issues link per slice, one blocked_by per blocker, and a rerun reuses issues by title.
describe("epicScript", () => {
  test("creates each issue once, links them, and a rerun creates nothing new", () => {
    const dir = mkdtempSync(join(tmpdir(), "epic-script-"));
    const bin = join(dir, "bin");
    const repo = join(dir, "repo");
    mkdirSync(bin);
    mkdirSync(repo);
    // A fake gh that remembers created titles in a file, so issue list finds them on the rerun.
    writeFileSync(join(bin, "gh"), `#!/bin/sh
echo "$*" >> "${dir}/calls"
case "$1 $2" in
  "issue list") grep -qxF "$TITLE" "${dir}/titles" 2>/dev/null && echo "https://github.com/o/r/issues/$(grep -nxF "$TITLE" "${dir}/titles" | cut -d: -f1)" ;;
  "issue create") echo "$4" >> "${dir}/titles"; echo "https://github.com/o/r/issues/$(wc -l < "${dir}/titles" | tr -d ' ')" ;;
  "api repos/{owner}/{repo}/issues/"*) ;;
esac
case "$*" in *"--jq .id"*) echo 100 ;; esac
`, { mode: 0o755 });
    const env = { ...process.env, PATH: `${bin}:${process.env.PATH}` };
    execFileSync("git", ["init", "-q"], { cwd: repo, env });
    execFileSync("git", ["remote", "add", "origin", "https://github.com/o/r.git"], { cwd: repo, env });
    const script = epicScript(epic);
    const run = () => execFileSync("sh", ["-c", script], { cwd: repo, env }).toString();
    expect(run()).toMatch(/^CHIEF_EPIC https:\/\/github\.com\/o\/r\/issues\/1$/m);
    const calls = () => readFileSync(join(dir, "calls"), "utf8").split("\n").filter(Boolean);
    const first = calls();
    expect(first.filter((c) => c.startsWith("issue create"))).toHaveLength(3);
    expect(first.filter((c) => c.includes("/sub_issues"))).toHaveLength(2);
    expect(first.filter((c) => c.includes("/dependencies/blocked_by"))).toHaveLength(1);
    expect(run()).toContain("CHIEF_EPIC https://github.com/o/r/issues/1");
    expect(calls().filter((c) => c.startsWith("issue create"))).toHaveLength(3);
  });
});
