import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { epicScript, githubRepo } from "../src/forge/forge";
import { parseEpic, type Epic } from "../src/architect/epic";

const epic = parseEpic("# Epic: Sessions\n## Summary\ns\n## Slices\n### S1: Store\nDemo: d\nBlocked by: none\nb\n### S2: Login\nDemo: d\nBlocked by: S1\nb\n") as Epic;

/** A fake gh over files in dir: `issues` holds `number<TAB>id<TAB>url<TAB>title` lines (the whole paginated list; gh does the paging),
 * `links` holds `path id` lines. `fail-list` makes the issue scan fail; `deny` makes every link write fail. */
function sandbox(origin = "https://github.com/o/r.git", extraEnv: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "epic-script-"));
  const bin = join(dir, "bin");
  const repo = join(dir, "repo");
  mkdirSync(bin);
  mkdirSync(repo);
  writeFileSync(join(dir, "issues"), "");
  writeFileSync(join(dir, "links"), "");
  writeFileSync(join(bin, "gh"), `#!/bin/sh
echo "$*" >> "${dir}/calls"
case "$*" in
  "api --hostname github.com --paginate repos/o/r/issues?state=all&per_page=100 --jq "*) [ -f "${dir}/fail-list" ] && exit 1; cat "${dir}/issues" ;;
  "issue create -R github.com/o/r --title "*) n=$(($(wc -l < "${dir}/issues") + 1)); u="\${URL_HOST:-github.com}"; printf '%s\\t%s\\thttps://%s/o/r/issues/%s\\t%s\\n' "$n" "$((1000 + n))" "$u" "$n" "$6" >> "${dir}/issues"; echo "https://$u/o/r/issues/$n" ;;
  "api --hostname github.com repos/o/r/issues/"*" --jq .id") n=\${4##*/}; echo $((1000 + n)) ;;
  "api --hostname github.com repos/o/r/"*" -F "*) [ -f "${dir}/deny" ] && exit 1; grep -qxF "$4 \${6#*=}" "${dir}/links" && exit 1; echo "$4 \${6#*=}" >> "${dir}/links" ;;
  "api --hostname github.com --paginate repos/o/r/"*" --jq .[].id") grep "^$5 " "${dir}/links" | cut -d' ' -f2 ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 });
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, GH_HOST: "ghe.example.com", ...extraEnv };
  execFileSync("git", ["init", "-q"], { cwd: repo, env });
  execFileSync("git", ["remote", "add", "origin", origin], { cwd: repo, env });
  const run = () => spawnSync("sh", ["-c", epicScript(epic)], { cwd: repo, env, encoding: "utf8" });
  const calls = () => existsSync(join(dir, "calls")) ? readFileSync(join(dir, "calls"), "utf8").split("\n").filter(Boolean) : [];
  const creates = () => calls().filter((c) => c.startsWith("issue create"));
  return { dir, run, calls, creates };
}

// Contract: one issue per epic and slice, one sub_issues link per slice, one blocked_by per blocker, and a rerun reuses issues by title.
describe("epicScript", () => {
  test("creates each issue once, links them, and a rerun creates nothing new", () => {
    const { run, calls, creates } = sandbox();
    expect(run().stdout).toMatch(/^CHIEF_EPIC https:\/\/github\.com\/o\/r\/issues\/1$/m);
    expect(creates()).toHaveLength(3);
    expect(calls().filter((c) => c.includes("/sub_issues -F"))).toHaveLength(2);
    expect(calls().filter((c) => c.includes("/dependencies/blocked_by -F"))).toHaveLength(1);
    // The rerun's link writes fail as already linked; GitHub lists them, so the run still succeeds.
    const rerun = run();
    expect(rerun.status).toBe(0);
    expect(rerun.stdout).toContain("CHIEF_EPIC https://github.com/o/r/issues/1");
    expect(creates()).toHaveLength(3);
  });

  test("reuses an exact title found past the first page of issues", () => {
    const { dir, run, creates } = sandbox();
    const others = Array.from({ length: 40 }, (_, i) => `${i + 1}\t${1001 + i}\thttps://github.com/o/r/issues/${i + 1}\tEpic: Sessions (old ${i})`);
    writeFileSync(join(dir, "issues"), [...others, "41\t1041\thttps://github.com/o/r/issues/41\tEpic: Sessions", ""].join("\n"));
    expect(run().stdout).toContain("CHIEF_EPIC https://github.com/o/r/issues/41");
    expect(creates()).toHaveLength(2);
  });

  test("a failed issue scan fails the script before any issue is created", () => {
    const { dir, run, creates } = sandbox();
    writeFileSync(join(dir, "fail-list"), "");
    const result = run();
    expect(result.status).not.toBe(0);
    expect(result.stdout).not.toContain("CHIEF_EPIC");
    expect(creates()).toHaveLength(0);
  });

  test("a denied link write fails the script without a CHIEF_EPIC line", () => {
    const { dir, run } = sandbox();
    writeFileSync(join(dir, "deny"), "");
    const result = run();
    expect(result.status).not.toBe(0);
    expect(result.stdout).not.toContain("CHIEF_EPIC");
  });

  // The sandbox sets GH_HOST to another host; the fake gh answers only github.com-qualified calls.
  test("every gh call targets origin's host despite a conflicting GH_HOST", () => {
    const { run, calls } = sandbox();
    expect(run().status).toBe(0);
    const commands = calls().filter((c) => /^(api|issue) /.test(c)); // multi-line issue bodies add other log lines
    expect(commands.length).toBeGreaterThan(5);
    expect(commands.every((c) => c.startsWith("api --hostname github.com ") || c.startsWith("issue create -R github.com/o/r "))).toBe(true);
  });

  test("an issue URL on another host fails the script without a CHIEF_EPIC line", () => {
    const { run } = sandbox(undefined, { URL_HOST: "ghe.example.com" });
    const result = run();
    expect(result.status).not.toBe(0);
    expect(result.stdout).not.toContain("CHIEF_EPIC");
  });

  test("a non-GitHub origin with github in its path is refused before any gh call", () => {
    const { run, calls } = sandbox("https://gitlab.com/team/github-migration.git");
    const result = run();
    expect(result.status).not.toBe(0);
    expect(calls()).toHaveLength(0);
  });
});

describe("githubRepo", () => {
  test.each([
    ["https://github.com/o/r.git", "o/r"],
    ["https://github.com/o/r", "o/r"],
    ["https://token@github.com/o/r.git/", "o/r"],
    ["git@github.com:o/r.git", "o/r"],
    ["ssh://git@github.com/o/r.git", "o/r"],
    ["https://gitlab.com/team/github-migration.git", null],
    ["git@gitlab.com:github/r.git", null],
    ["https://github.com.evil.io/o/r.git", null],
    ["", null],
  ])("%s is %s", (remote, repo) => expect(githubRepo(remote)).toBe(repo));
});
