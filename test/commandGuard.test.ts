import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, readlinkSync, realpathSync, symlinkSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { guardScript, guardShim, installScript, piExtension } from "../src/research/commandGuard";

// Contracts (docs/specs/plan-chains.md "Command Guard"): for a marked Chief worker thread, a Bash call that pipes into tail/head or runs in the
// background exits 2 with a `[chief-guard]` reason on stderr; every other call exits 0. An unmarked thread never reaches node. Every failure
// lets the command run. install.sh merges one hook into the owner's settings, idempotently, and never writes a settings file it cannot parse.
const dirs: string[] = [];
afterEach(() => { vi.unstubAllEnvs(); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const temp = (prefix: string) => { const dir = mkdtempSync(join(tmpdir(), prefix)); dirs.push(dir); return dir; };

/** A guard folder as publishGuard writes it, with a marker for thread thr_x. */
function guardDir() {
  const dir = temp("chief-guard-");
  writeFileSync(join(dir, "guard.sh"), guardShim());
  writeFileSync(join(dir, "guard.mjs"), guardScript());
  writeFileSync(join(dir, "pi-extension.ts"), piExtension(join(dir, "guard.sh")));
  writeFileSync(join(dir, "install.sh"), installScript(dir));
  mkdirSync(join(dir, "threads"));
  writeFileSync(join(dir, "threads", "thr_x"), "thr_x\n");
  return dir;
}

function run(dir: string, payload: unknown, threadId: string | null = "thr_x", env: Record<string, string> = {}, cwd?: string) {
  const input = typeof payload === "string" ? payload : JSON.stringify(payload);
  const { BB_THREAD_ID: _ignored, ...base } = process.env;
  const result = spawnSync("/bin/sh", [join(dir, "guard.sh")], { input, cwd, encoding: "utf8", env: { ...base, ...(threadId ? { BB_THREAD_ID: threadId } : {}), ...env } });
  return { status: result.status, stderr: result.stderr };
}
const MATCHER = "Bash|Write|Edit|MultiEdit|NotebookEdit";
const bash = (command: string, extra: object = {}) => ({ tool_name: "Bash", tool_input: { command, ...extra } });

const REFUSED = [
  "npm test | tail -20", "git log|head", "x |& tail", "echo $(ls | head -1)", "cmd | /usr/bin/tail -n 5",
  "sleep 60 &", "npm run dev & curl localhost", "nohup npm start", "(build) & wait", "foo; disown", "setsid foo",
  "echo ok\nnpm test | tail", "cat <<EOF\nbody\nEOF\nls | head",
  "echo '<<EOF'\nls | head", "echo \"<<EOF\"\nsleep 60 &", "# example <<EOF\nls | tail", "cat <<<x\nls | head", "echo $((1<<2))\nsleep 1 &",
  "cat <<EOF | tail\nbody\nEOF", "true || x | /usr/bin/head", "ls |\n head",
  "cat <<'END MARK'\nbody\nEND MARK\nsleep 1 &", "cat <<\"A B\"\nsleep 1 &\nA B\nls | tail",
  "npm test | 2>/dev/null head", "cat data | >cut.log tail -n 1", ">/tmp/log nohup npm start", "npm test | 2>&1 tail",
  "npm test | he\\\nad -n 5", "no\\\nhup npm start",
];
const ALLOWED = [
  "a || head -n 3 f", "head -n 50 file", "tail -n 20 log", "make 2>&1", "cmd &> out.log", "a && b", "echo x >&2",
  'git commit -m "fix | head & tail"', "grep 'a|tail' f", "# run | tail later", "ls # | tail", "cat nohup.out", "echo $# ${#x}",
  "bb thread tell --message-file - <<'EOF'\nsent | tail and & more\nEOF", "bb thread tell --message-file - <<-EOF\n\tx | head\n\tEOF\nls",
  "bash /Users/x/.bb/chief/heavy/chief-heavy-0123456789ab.sh test -- npm test", "cat <<<'a | tail'",
  "true ||/usr/bin/head -n 3 f", "echo x >|head", "cat ./nohup", "ls >| setsid", "cat <<EOF\nsleep 1 &\nEOF\nls",
  ">nohup echo hello", "echo hi 2>head", "cat f <nohup", "echo hi &>setsid",
  // Input the shell rejects as a whole never runs, so a refusal-looking prefix does not block it.
  "printf x | tail; echo 'unfinished", "sleep 1 & echo \"unfinished", "ls | head; (echo x", "cat <<'unfinished\nls | tail",
];

describe("guard.sh with a marked thread", () => {
  test.each(REFUSED)("refuses %j with exit 2 and a [chief-guard] reason", (command) => {
    const dir = guardDir();
    const { status, stderr } = run(dir, bash(command));
    expect(status).toBe(2);
    expect(stderr.startsWith("[chief-guard]")).toBe(true);
    expect(stderr.length).toBeGreaterThan(30);
  });

  test.each(ALLOWED)("lets %j run", (command) => {
    expect(run(guardDir(), bash(command)).status).toBe(0);
  });

  test("run_in_background refuses whatever the command is", () => {
    const { status, stderr } = run(guardDir(), bash("npm test", { run_in_background: true }));
    expect(status).toBe(2);
    expect(stderr.startsWith("[chief-guard]")).toBe(true);
    expect(run(guardDir(), bash("npm test", { run_in_background: false })).status).toBe(0);
  });

  test.each([
    ["invalid JSON", "{not json"],
    ["empty input", ""],
    ["a non-Bash tool", { tool_name: "Read", tool_input: { file_path: "x | tail" } }],
    ["a Bash call without a command", { tool_name: "Bash", tool_input: {} }],
    ["a non-object tool input", { tool_name: "Bash", tool_input: "ls | tail" }],
  ])("fails open on %s", (_name, payload) => {
    expect(run(guardDir(), payload as never).status).toBe(0);
  });

  test("fails open when guard.mjs is missing", () => {
    const dir = guardDir();
    rmSync(join(dir, "guard.mjs"));
    expect(run(dir, bash("ls | tail")).status).toBe(0);
  });

  test("fails open when node is not on PATH", () => {
    const bin = temp("chief-nopath-"); // only dirname, so the script reaches its node check
    symlinkSync("/usr/bin/dirname", join(bin, "dirname"));
    expect(run(guardDir(), bash("ls | tail"), "thr_x", { PATH: bin }).status).toBe(0);
  });
});

/** A guard folder whose only marker is read-only: for thread thr_ro, or for environment env_ro, per `marker`. */
function readOnlyDir(marker: "thread" | "env" | "both" = "thread") {
  const dir = guardDir();
  rmSync(join(dir, "threads"), { recursive: true });
  mkdirSync(join(dir, "read-only", "threads"), { recursive: true });
  mkdirSync(join(dir, "read-only", "envs"), { recursive: true });
  if (marker !== "env") writeFileSync(join(dir, "read-only", "threads", "thr_ro"), "thr_ro\n");
  if (marker !== "thread") writeFileSync(join(dir, "read-only", "envs", "env_ro"), "env_ro\n");
  return dir;
}
const STORAGE = "/tmp/chief-ro-storage/thr_ro";
const write = (file: string, tool = "Write") => ({ tool_name: tool, tool_input: tool === "NotebookEdit" ? { notebook_path: file } : { file_path: file } });
/** Runs as thread `thr_ro` (or `threadId`) in environment env_ro with its own storage. */
const runRo = (dir: string, payload: unknown, env: Record<string, string> = {}, threadId: string | null = "thr_ro", cwd?: string) =>
  run(dir, payload, threadId, { BB_ENVIRONMENT_ID: "env_ro", BB_THREAD_STORAGE: STORAGE, ...env }, cwd);

describe("guard.sh in read-only mode", () => {
  const TOOLS = ["Write", "Edit", "MultiEdit", "NotebookEdit"];
  const REFUSED_PATHS = [`${STORAGE}/../x`, `${STORAGE}-other/f`, "/repo/src/a.ts", STORAGE.replace("/thr_ro", ""), "/etc/passwd"];
  const ALLOWED_PATHS = [`${STORAGE}/notes.md`, `${STORAGE}/a/b/c.md`, STORAGE, `${STORAGE}/a/../b.md`];

  describe.each([["thread marker", "thread"], ["environment marker", "env"], ["both markers", "both"]] as const)("with the %s", (_name, marker) => {
    const asEnvOnly = marker === "env" ? "thr_helper" : "thr_ro";
    test.each(TOOLS.flatMap((tool) => REFUSED_PATHS.map((file) => [tool, file])))("%s to %s exits 2 with one [chief-guard] line naming the storage", (tool, file) => {
      const { status, stderr } = runRo(readOnlyDir(marker), write(file, tool), {}, asEnvOnly);
      expect(status).toBe(2);
      expect(stderr.startsWith("[chief-guard]")).toBe(true);
      expect(stderr.trim().split("\n")).toHaveLength(1);
      expect(stderr).toContain(STORAGE);
    });
    test.each(TOOLS.flatMap((tool) => ALLOWED_PATHS.map((file) => [tool, file])))("%s to %s exits 0", (tool, file) => {
      expect(runRo(readOnlyDir(marker), write(file, tool), {}, asEnvOnly).status).toBe(0);
    });
    test("a relative path resolves against the cwd, an unset or empty BB_THREAD_STORAGE refuses every write, other tools and Bash pass", () => {
      const dir = readOnlyDir(marker);
      const storage = realpathSync(temp("chief-ro-cwd-")); // cwd is the real path; the guard does not resolve symlinks
      expect(runRo(dir, write("notes.md"), { BB_THREAD_STORAGE: storage }, asEnvOnly, storage).status).toBe(0);
      expect(runRo(dir, write("notes.md"), { BB_THREAD_STORAGE: storage }, asEnvOnly, tmpdir()).status).toBe(2);
      expect(runRo(dir, write("../notes.md"), { BB_THREAD_STORAGE: storage }, asEnvOnly, storage).status).toBe(2);
      for (const unset of ["", undefined]) {
        const { status, stderr } = runRo(dir, write(`${STORAGE}/n.md`), { BB_THREAD_STORAGE: unset as never }, asEnvOnly);
        expect(status).toBe(2);
        expect(stderr.startsWith("[chief-guard]")).toBe(true);
      }
      expect(runRo(dir, bash("npm test | tail"), {}, asEnvOnly).status).toBe(0);
      expect(runRo(dir, bash("sleep 1 &"), {}, asEnvOnly).status).toBe(0);
      expect(runRo(dir, { tool_name: "Read", tool_input: { file_path: "/repo/a.ts" } }, {}, asEnvOnly).status).toBe(0);
      expect(runRo(dir, { tool_name: "Write", tool_input: {} }, {}, asEnvOnly).status).toBe(0);
      expect(runRo(dir, "{not json", {}, asEnvOnly).status).toBe(0);
    });
  });

  test("an environment marker does not cover a thread in another environment, and an id with no marker exits 0 without starting node", () => {
    const dir = readOnlyDir("both");
    const bin = temp("chief-fakebin-");
    const sentinel = join(bin, "node-ran");
    writeFileSync(join(bin, "node"), `#!/bin/sh\ntouch "${sentinel}"\nexit 2\n`, { mode: 0o755 });
    const PATH = `${bin}:${process.env.PATH}`;
    expect(runRo(dir, write("/repo/a.ts"), { BB_ENVIRONMENT_ID: "env_other", PATH }, "thr_other").status).toBe(0);
    expect(runRo(dir, write("/repo/a.ts"), { BB_ENVIRONMENT_ID: "", PATH }, "thr_other").status).toBe(0);
    expect(existsSync(sentinel)).toBe(false);
    for (const tool of ["Write", "Edit", "MultiEdit", "NotebookEdit"]) expect(runRo(dir, write("/repo/a.ts", tool), { BB_ENVIRONMENT_ID: "env_other" }, "thr_other").status).toBe(0);
  });

  test("a worker marker wins over a read-only marker: worker rules apply, even with CHIEF_GUARD_MODE set in the caller's environment", () => {
    const dir = readOnlyDir("both");
    mkdirSync(join(dir, "threads"));
    writeFileSync(join(dir, "threads", "thr_ro"), "thr_ro\n");
    for (const env of [{}, { CHIEF_GUARD_MODE: "read-only" }]) {
      expect(runRo(dir, write("/repo/a.ts"), env).status).toBe(0);
      expect(runRo(dir, write("/repo/a.ts", "Edit"), env).status).toBe(0);
      const refused = runRo(dir, bash("x | tail"), env);
      expect(refused.status).toBe(2);
      expect(refused.stderr.startsWith("[chief-guard]")).toBe(true);
    }
  });

  test("a worker thread gets no read-only checks: Write outside any storage passes", () => {
    expect(run(guardDir(), write("/repo/a.ts"), "thr_x", { BB_THREAD_STORAGE: STORAGE }).status).toBe(0);
  });
});

describe("guard.sh scope", () => {
  test.each([["unset", null], ["an id with no marker", "thr_other"]])("exits 0 for a refused command and never starts node when BB_THREAD_ID is %s", (_name, threadId) => {
    const dir = guardDir();
    const bin = temp("chief-fakebin-");
    const sentinel = join(bin, "node-ran");
    writeFileSync(join(bin, "node"), `#!/bin/sh\ntouch "${sentinel}"\nexit 2\n`, { mode: 0o755 });
    const { status } = run(dir, bash("ls | tail"), threadId, { PATH: `${bin}:${process.env.PATH}` });
    expect(status).toBe(0);
    expect(existsSync(sentinel)).toBe(false);
    expect(run(dir, bash("sleep 1 &"), threadId).status).toBe(0);
    expect(run(dir, bash("ls", { run_in_background: true }), threadId).status).toBe(0);
  });
});

describe("pi extension", () => {
  /** The extension text with its few type annotations stripped, evaluated with Node's require and a fake pi that records its handlers. */
  function load(guardShPath: string) {
    const code = piExtension(guardShPath)
      .replace(/^import type .*$/m, "")
      .replace(/^import \{ (.*) \} from "(node:[a-z_]+)"$/gm, 'const { $1 } = require("$2")')
      .replace("export default function (pi: ExtensionAPI)", "exports.default = function (pi)")
      .replace(" as { command?: unknown; path?: unknown }", "")
      .replace("(path: string, cwd: string)", "(path, cwd)");
    const exported: { default?: (pi: unknown) => void } = {};
    new Function("require", "exports", code)(createRequire(import.meta.url), exported);
    const handlers: Record<string, (event: unknown) => Promise<unknown>> = {};
    exported.default!({ on: (name: string, handler: (event: unknown) => Promise<unknown>) => { handlers[name] = handler; } });
    // The second argument of a pi tool_call handler is its context; the tool's cwd is all the extension reads.
    return (event: unknown, cwd = "/repo") => handlers.tool_call!(event, { cwd });
  }
  const call = (command: unknown, toolName = "bash") => ({ toolName, input: { command } });

  test("blocks a refused bash call with the guard's reason and lets everything else through", async () => {
    const dir = guardDir();
    vi.stubEnv("BB_THREAD_ID", "thr_x");
    const handler = load(join(dir, "guard.sh"));
    const blocked = await handler(call("ls | head")) as { block: boolean; reason: string };
    expect(blocked.block).toBe(true);
    expect(blocked.reason.startsWith("[chief-guard]")).toBe(true);
    expect(await handler(call("head -n 3 f"))).toBeUndefined();
    expect(await handler(call("ls | head", "read"))).toBeUndefined();
    expect(await handler(call(42))).toBeUndefined();
  });

  test("in a read-only thread a write or edit outside the storage is blocked through the same guard, inside passes, bash is unchanged", async () => {
    const dir = readOnlyDir("thread");
    vi.stubEnv("BB_THREAD_ID", "thr_ro");
    vi.stubEnv("BB_ENVIRONMENT_ID", "env_ro");
    vi.stubEnv("BB_THREAD_STORAGE", STORAGE);
    const handler = load(join(dir, "guard.sh"));
    const file = (path: unknown, toolName: string) => ({ toolName, input: { path } });
    for (const toolName of ["write", "edit"]) {
      const blocked = await handler(file("/repo/a.ts", toolName)) as { block: boolean; reason: string };
      expect(blocked.block).toBe(true);
      expect(blocked.reason.startsWith("[chief-guard]")).toBe(true);
      expect(await handler(file(`${STORAGE}/notes.md`, toolName))).toBeUndefined();
      expect(await handler(file(42, toolName))).toBeUndefined();
    }
    expect(await handler(file("/repo/a.ts", "read"))).toBeUndefined();
    expect(await handler(call("ls | head"))).toBeUndefined();
  });

  test("write and edit are checked at the path pi resolves: home-relative, at-prefixed, file: and cwd-relative notation, not the literal text", async () => {
    const dir = readOnlyDir("thread");
    vi.stubEnv("BB_THREAD_ID", "thr_ro");
    vi.stubEnv("BB_THREAD_STORAGE", STORAGE);
    vi.stubEnv("HOME", dirname(STORAGE));
    const handler = load(join(dir, "guard.sh"));
    const verdict = async (path: string, cwd?: string, toolName = "write") => !!(await handler({ toolName, input: { path } }, cwd));
    for (const toolName of ["write", "edit"]) {
      for (const allowed of ["~/thr_ro/notes.md", `@${STORAGE}/notes.md`, `file://${STORAGE}/notes.md`, "~/thr_ro/a/../b.md"]) expect(await verdict(allowed, "/repo", toolName)).toBe(false);
      for (const refused of ["~/other/notes.md", "~/thr_ro/../x.md", "~", "@/repo/a.ts", "file:///repo/a.ts"]) expect(await verdict(refused, STORAGE, toolName)).toBe(true);
    }
    expect(await verdict("notes.md", STORAGE)).toBe(false);
    expect(await verdict("notes.md", "/repo")).toBe(true);
    expect(await verdict("../notes.md", STORAGE)).toBe(true);
  });

  test("in a worker thread write and edit pass", async () => {
    vi.stubEnv("BB_THREAD_ID", "thr_x");
    const handler = load(join(guardDir(), "guard.sh"));
    expect(await handler({ toolName: "write", input: { path: "/repo/a.ts" } })).toBeUndefined();
  });

  test("fails open when guard.sh is missing, for a marked thread too", async () => {
    vi.stubEnv("BB_THREAD_ID", "thr_x");
    const handler = load(join(temp("chief-missing-"), "guard.sh"));
    expect(await handler(call("ls | head"))).toBeUndefined();
  });

  test("a shell exit 2 without a [chief-guard] reason lets the command run", async () => {
    const dir = guardDir();
    writeFileSync(join(dir, "guard.sh"), "echo broken >&2\nexit 2\n");
    expect(await load(join(dir, "guard.sh"))(call("ls | head"))).toBeUndefined();
  });
});

describe("install.sh", () => {
  const hookOf = (command: string, matcher = MATCHER) => ({ matcher, hooks: [{ type: "command", command, timeout: 5 }] });
  const unrelated = { matcher: "Bash", hooks: [{ type: "command", command: "rtk hook claude" }] };

  function install(dir: string, home: string) {
    const result = spawnSync("/bin/sh", [join(dir, "install.sh")], { encoding: "utf8", env: { ...process.env, HOME: home } });
    return { status: result.status, stdout: result.stdout };
  }
  const settingsPath = (home: string) => join(home, ".claude", "settings.json");
  const extPath = (home: string) => join(home, ".pi", "agent", "extensions", "chief-guard.ts");
  function homeWith(settings: string | null) {
    const home = temp("chief-home-");
    if (settings !== null) { mkdirSync(join(home, ".claude")); writeFileSync(settingsPath(home), settings); }
    return home;
  }

  test("adds one hook entry, keeps every other key and hook, saves a backup and copies the pi extension; a second run changes nothing", () => {
    const dir = guardDir();
    const original = JSON.stringify({ model: "x", hooks: { PreToolUse: [unrelated], Stop: [{ hooks: [] }] } }, null, 2);
    const home = homeWith(original);
    expect(install(dir, home).status).toBe(0);
    const first = readFileSync(settingsPath(home), "utf8");
    const settings = JSON.parse(first);
    expect(settings.model).toBe("x");
    expect(settings.hooks.Stop).toEqual([{ hooks: [] }]);
    expect(settings.hooks.PreToolUse).toHaveLength(2);
    expect(settings.hooks.PreToolUse[0]).toEqual(unrelated);
    expect(settings.hooks.PreToolUse[1]).toEqual(hookOf(`/bin/sh -c '[ -f "$0" ] || exit 0; exec /bin/sh "$0"' '${join(dir, "guard.sh")}'`));
    expect(readFileSync(`${settingsPath(home)}.chief-guard.bak`, "utf8")).toBe(original);
    expect(readFileSync(extPath(home), "utf8")).toBe(readFileSync(join(dir, "pi-extension.ts"), "utf8"));

    expect(install(dir, home).status).toBe(0);
    expect(readFileSync(settingsPath(home), "utf8")).toBe(first);
    expect(readFileSync(extPath(home), "utf8")).toBe(readFileSync(join(dir, "pi-extension.ts"), "utf8"));
  });

  test("creates the settings file when it is missing, and the registered hook command passes a clean call, refuses a bad one and fails open without guard.sh", () => {
    const dir = guardDir();
    const home = homeWith(null);
    expect(install(dir, home).status).toBe(0);
    const command = JSON.parse(readFileSync(settingsPath(home), "utf8")).hooks.PreToolUse[0].hooks[0].command as string;
    const hook = (payload: unknown) => spawnSync("/bin/sh", ["-c", command], { input: JSON.stringify(payload), encoding: "utf8", env: { ...process.env, BB_THREAD_ID: "thr_x" } });
    expect(hook(bash("ls")).status).toBe(0);
    expect(hook(bash("ls | tail")).status).toBe(2);
    rmSync(join(dir, "guard.sh"));
    expect(hook(bash("ls | tail")).status).toBe(0);
  });

  test("an unrelated hook that mentions the guard path does not count as installed", () => {
    const dir = guardDir();
    const diagnostic = { matcher: "Bash", hooks: [{ type: "command", command: `echo ${join(dir, "guard.sh")} >> /tmp/log` }] };
    const home = homeWith(JSON.stringify({ hooks: { PreToolUse: [diagnostic] } }));
    expect(install(dir, home).status).toBe(0);
    const entries = JSON.parse(readFileSync(settingsPath(home), "utf8")).hooks.PreToolUse;
    expect(entries).toHaveLength(2);
    expect(entries[0]).toEqual(diagnostic);
    const first = readFileSync(settingsPath(home), "utf8");
    expect(install(dir, home).status).toBe(0);
    expect(readFileSync(settingsPath(home), "utf8")).toBe(first);
  });

  const guardCommand = (dir: string) => `/bin/sh -c '[ -f "$0" ] || exit 0; exec /bin/sh "$0"' '${join(dir, "guard.sh")}'`;

  test("an old Bash-only guard entry is upgraded in place: one guard entry, same position, other hooks and keys kept, backup of the old file, second run changes nothing", () => {
    const dir = guardDir();
    const old = hookOf(guardCommand(dir), "Bash");
    const original = JSON.stringify({ model: "x", hooks: { PreToolUse: [unrelated, old, { matcher: "Read", hooks: [] }], Stop: [] } }, null, 2);
    const home = homeWith(original);
    expect(install(dir, home).stdout).toContain("upgraded");
    const first = readFileSync(settingsPath(home), "utf8");
    const settings = JSON.parse(first);
    expect(settings.model).toBe("x");
    expect(settings.hooks.Stop).toEqual([]);
    expect(settings.hooks.PreToolUse).toEqual([unrelated, hookOf(guardCommand(dir)), { matcher: "Read", hooks: [] }]);
    expect(readFileSync(`${settingsPath(home)}.chief-guard.bak`, "utf8")).toBe(original);
    const again = install(dir, home);
    expect(again.stdout).toContain("already present");
    expect(readFileSync(settingsPath(home), "utf8")).toBe(first);
    expect(readFileSync(`${settingsPath(home)}.chief-guard.bak`, "utf8")).toBe(original);
  });

  test("a guard entry that already has the new matcher is left byte-for-byte and writes no backup", () => {
    const dir = guardDir();
    const text = JSON.stringify({ hooks: { PreToolUse: [hookOf(guardCommand(dir))] } }, null, 2) + "\n";
    const home = homeWith(text);
    expect(install(dir, home).status).toBe(0);
    expect(readFileSync(settingsPath(home), "utf8")).toBe(text);
    expect(existsSync(`${settingsPath(home)}.chief-guard.bak`)).toBe(false);
  });

  test("a guard hook that shares an old Bash entry with an unrelated hook: the unrelated hook keeps its matcher and stays alone, only Chief's hook moves to the expanded matcher in an entry after it; second run changes nothing", () => {
    const dir = guardDir();
    const guardHook = { type: "command", command: guardCommand(dir), timeout: 5 };
    const shared = { matcher: "Bash", hooks: [{ type: "command", command: "rtk hook claude" }, guardHook] };
    const original = JSON.stringify({ hooks: { PreToolUse: [shared, { matcher: "Read", hooks: [] }] } }, null, 2);
    const home = homeWith(original);
    expect(install(dir, home).stdout).toContain("upgraded");
    const first = readFileSync(settingsPath(home), "utf8");
    expect(JSON.parse(first).hooks.PreToolUse).toEqual([unrelated, hookOf(guardCommand(dir)), { matcher: "Read", hooks: [] }]);
    expect(readFileSync(`${settingsPath(home)}.chief-guard.bak`, "utf8")).toBe(original);
    expect(install(dir, home).stdout).toContain("already present");
    expect(readFileSync(settingsPath(home), "utf8")).toBe(first);
  });

  test("a symlinked, private settings file stays a link and keeps its mode; a new settings file is private", () => {
    const dir = guardDir();
    const home = homeWith(null);
    const dotfiles = temp("chief-dotfiles-");
    writeFileSync(join(dotfiles, "settings.json"), JSON.stringify({ model: "x" }), { mode: 0o600 });
    chmodSync(join(dotfiles, "settings.json"), 0o600);
    mkdirSync(join(home, ".claude"));
    symlinkSync(join(dotfiles, "settings.json"), settingsPath(home));
    for (let round = 0; round < 2; round++) {
      expect(install(dir, home).status).toBe(0);
      expect(lstatSync(settingsPath(home)).isSymbolicLink()).toBe(true);
      expect(statSync(join(dotfiles, "settings.json")).mode & 0o777).toBe(0o600);
    }
    const settings = JSON.parse(readFileSync(join(dotfiles, "settings.json"), "utf8"));
    expect(settings.model).toBe("x");
    expect(settings.hooks.PreToolUse).toHaveLength(1);

    const fresh = homeWith(null);
    expect(install(dir, fresh).status).toBe(0);
    expect(statSync(settingsPath(fresh)).mode & 0o777).toBe(0o600);
  });

  test("a settings symlink whose target is missing is left alone: exit 1, link and target unchanged, no extension", () => {
    const dir = guardDir();
    const home = homeWith(null);
    const target = join(temp("chief-dotfiles-"), "settings.json");
    mkdirSync(join(home, ".claude"));
    symlinkSync(target, settingsPath(home));
    expect(install(dir, home).status).toBe(1);
    expect(lstatSync(settingsPath(home)).isSymbolicLink()).toBe(true);
    expect(readlinkSync(settingsPath(home))).toBe(target);
    expect(existsSync(target)).toBe(false);
    expect(existsSync(extPath(home))).toBe(false);
  });

  test.each([["invalid JSON", "{ nope"], ["a JSON list", "[]"], ["a hooks value that is not an object", '{"hooks":[]}']])("%s: the settings file is left untouched, exit 1, no backup, no extension", (_name, text) => {
    const dir = guardDir();
    const home = homeWith(text);
    const { status, stdout } = install(dir, home);
    expect(status).toBe(1);
    expect(stdout.trim().split("\n")).toHaveLength(1);
    expect(readFileSync(settingsPath(home), "utf8")).toBe(text);
    expect(existsSync(`${settingsPath(home)}.chief-guard.bak`)).toBe(false);
    expect(existsSync(extPath(home))).toBe(false);
  });
});
