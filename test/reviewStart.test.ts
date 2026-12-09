import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { deferred, disposals, headOf, pr, SHA_A, SHA_B, world, type Options } from "./reviewWorld";
import { nativeLines } from "./harness";
import { isSpawnLine, NOTIFICATIONS_OFF, SPAWN_PREFIX } from "./spawnLine";
import { helperPrompt, loadLenses } from "../src/review/lenses";
import { modelFlags } from "../src/host/bb";
import type { PinnedHead } from "../src/review/reviewBrief";
import type { PlanWave } from "../src/plan/waveSchedule";
import * as sdkTesting from "@get-bb/plugin-sdk/testing";
import { provideSdk } from "./sdk";

// The context-write tests count every artifact write: they switch the lens helper files off.
const lensHook = vi.hoisted(() => ({ off: false }));
vi.mock("../src/review/lenses", async (importActual) => {
  const actual = await importActual<typeof import("../src/review/lenses")>();
  return { ...actual, loadLenses: () => (lensHook.off ? [] : actual.loadLenses()) };
});
vi.mock("node:child_process", async (importOriginal) => (await import("./execMock")).builderPassMock(await importOriginal()));

provideSdk(sdkTesting);

// Contract: the Review attempt module (reviewStart.ts) at its own interface. Its faults, its frozen identity and its
// whole-review budget are owned here; the broad reply/brief matrix stays in server.test.ts "review attempt oracle".
// Controlled local integration evidence: a fake host and forge, the real ThreadStore, ledger and SQLite migrations,
// and a temp git repository where a slice is computed. The reviewer row comes from the real launch arguments.

// The one seam for the cleanup after a finished impact slice (impactSlice.ts removes its temp attributes dir with rm).
const fsHook = vi.hoisted(() => ({ rm: null as null | (() => Promise<void>) }));
vi.mock("node:fs/promises", async (importActual) => {
  const actual = await importActual<typeof import("node:fs/promises")>();
  return { ...actual, default: actual, rm: (...args: Parameters<typeof actual.rm>) => (fsHook.rm ? fsHook.rm() : actual.rm(...args)) };
});

/** The alert text is Chief-facing prose: only the file name and the error value are asserted. */
const containsAll = (message: string, ...values: string[]) => { for (const value of values) expect(message).toContain(value); };
/** The attempt folder's context file, as a prompt line would name it. */
const ATTEMPT_CONTEXT = /review-\d+\/[0-9a-f]{8}\/review-context\.md/;

afterEach(async () => {
  vi.useRealTimers();
  fsHook.rm = null;
  lensHook.off = false;
  while (disposals.length) await disposals.pop()!();
});

describe("identity: the gate pins each target's report and head once", () => {
  test("a report that lands while the forge head is pending does not move the attempt's identity", async () => {
    const w = world();
    w.worker("W1", { prUrl: pr(1), branch: "feature/one", reports: 2 });
    const head = deferred<PinnedHead | null>();
    w.forge.head.mockImplementation(() => head.promise);

    const run = w.review.startReview(w.chief, "W1");
    await vi.waitFor(() => expect(w.forge.head).toHaveBeenCalledTimes(1));
    w.nextReport("W1"); // chief_report's own reservation: report 3
    expect(w.store.get("W1")!.report_seq).toBe(3);
    head.resolve(headOf("feature/one"));
    await run;

    expect(w.row(w.reviewerLaunch()!.id)).toMatchObject({ reviewed_head_sha: SHA_B });
    expect(w.targetRows(w.reviewerLaunch()!.id)).toEqual([{ worker_thread_id: "W1", report_seq: 2, head_sha: SHA_B, pr_url: pr(1), branch: "feature/one" }]);
    expect(w.store.gate("task:W1")!.targets).toMatchObject([{ threadId: "W1", reportSeq: 2, headSha: SHA_B }]);
  });
});

describe("impact slice: optional enrichment never refuses the review", () => {
  const pinned = () => world({ projectPath: "/checkout", heads: { [pr(1)]: headOf("feature/one") } });

  test.each([
    ["rejects", () => Promise.reject(new Error("host down"))],
    ["throws synchronously", () => { throw new Error("host down"); }],
  ])("a host check that %s skips the slice at once and the review launches", async (_name, fail) => {
    const w = pinned();
    w.worker("W1", { prUrl: pr(1) });
    w.host.checkoutSkip.mockImplementation(fail as any); // real timers, no advancing: it must settle by itself

    const out = await w.review.startReview(w.chief, "W1");

    expect(out).toMatchObject({ threadId: w.reviewerLaunch()!.id, created: true });
    expect(w.managedSpawn.launch).toHaveBeenCalledTimes(1);
    expect(w.targetRows(w.reviewerLaunch()!.id)).toHaveLength(1);
    expect(w.contexts()).toHaveLength(1);
    expect(sliceSection(w.contexts()[0])).toContain("host down");
  });

  test("a host check that never answers holds the launch until the 30 s deadline, then the review launches with a deadline skip", async () => {
    const w = pinned();
    w.worker("W1", { prUrl: pr(1) });
    w.host.checkoutSkip.mockImplementation(() => new Promise(() => undefined));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });

    let settled = false;
    const run = w.review.startReview(w.chief, "W1").finally(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(0);
    expect(w.host.checkoutSkip).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(29_000);
    // The retained, bounded wait: nothing launched, nothing written, not settled.
    expect(settled).toBe(false);
    expect(w.launches).toEqual([]);
    expect(w.contexts()).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1_000);
    const out = await run;

    expect(out).toMatchObject({ threadId: w.reviewerLaunch()!.id, created: true });
    expect(w.managedSpawn.launch).toHaveBeenCalledTimes(1);
    expect(w.targetRows(w.reviewerLaunch()!.id)).toHaveLength(1);
    expect(w.contexts()[0]).toContain("## Impact slice");
    expect(pointersPerTarget(w.contexts()[0])).toEqual([0]);
  });
});

describe("review-context.md: written before the launch; a failed write inlines the context and never undoes the launch", () => {
  beforeEach(() => { lensHook.off = true; });
  const withHead = () => {
    const w = world({ heads: { [pr(1)]: headOf("feature/one") } });
    w.worker("W1", { prUrl: pr(1), branch: "feature/one" });
    return w;
  };
  const failContext = (w: ReturnType<typeof world>, fail: () => Promise<string> = () => Promise.reject(new Error("disk full"))) => w.host.writeArtifact.mockImplementation(fail as any);
  const FOLDER = /^review-1\/([0-9a-f]{8})\/review-context\.md$/;
  const nameOf = (w: ReturnType<typeof world>) => w.host.writeArtifact.mock.calls[0]![2];

  test("the context is written, and the prompt names the returned absolute path, before the reviewer is launched", async () => {
    const w = withHead();

    await w.review.startReview(w.chief, "W1");

    expect(w.events).toEqual([`artifact:${nameOf(w)}`, "launch:reviewer"]);
    expect(nameOf(w)).toMatch(FOLDER);
    const path = `/data/host_proj/chief/proj/W1/${nameOf(w)}`;
    const prompt: string = w.reviewerLaunch()!.args.prompt;
    const lines = prompt.split("\n");
    const boundary = lines.indexOf("## This review");
    const readLines = lines.filter((line) => line.includes(path));
    // The read-in-full policy is the line before the boundary that names the file and that a review without a context lacks.
    const bare = world();
    await bare.review.startBranchReview(bare.chief, { branch: "feature/x" });
    const bareLines = bare.reviewerLaunch()!.args.prompt.split("\n");
    const policyLines = lines.filter((line, index) => index < boundary && line.includes("review-context.md") && !bareLines.includes(line));
    expect(readLines).toHaveLength(1);
    expect(policyLines).toHaveLength(1);
    expect(lines.indexOf(policyLines[0]!)).toBeLessThan(boundary);
    expect(lines.indexOf(readLines[0]!)).toBeGreaterThan(boundary);
    expect(prompt).not.toContain("## review-context.md");
    expect(w.host.alertChief).not.toHaveBeenCalled();
    // The path the prompt names is the one the host returned: a prompt can never name a file that was not written.
    w.host.writeArtifact.mockClear();
    const other = world({ heads: { [pr(1)]: headOf("feature/one") } });
    other.worker("W1", { prUrl: pr(1), branch: "feature/one" });
    other.host.writeArtifact.mockImplementation(async () => "/elsewhere/returned/review-context.md");
    await other.review.startReview(other.chief, "W1");
    expect(other.reviewerLaunch()!.args.prompt.split("\n").filter((line: string) => line.includes("/elsewhere/returned/review-context.md"))).toHaveLength(1);
  });

  test("3 attempts on a 1 s and 2 s backoff before the launch, then one Chief alert; the launch still happens with the context inlined; the reply is unchanged", async () => {
    const w = withHead();
    failContext(w);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

    const run = w.review.startReview(w.chief, "W1");
    await vi.advanceTimersByTimeAsync(0);
    expect(w.host.writeArtifact).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(999);
    expect(w.host.writeArtifact).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(w.host.writeArtifact).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1_999);
    expect(w.host.writeArtifact).toHaveBeenCalledTimes(2);
    // The reviewer does not start while a context write is still being retried.
    expect(w.launches).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    const out = await run;

    expect(w.host.writeArtifact).toHaveBeenCalledTimes(3);
    expect(w.managedSpawn.launch).toHaveBeenCalledTimes(1);
    expect(w.host.alertChief).toHaveBeenCalledTimes(1);
    const name = nameOf(w);
    expect(name).toMatch(FOLDER);
    expect(new Set(w.host.writeArtifact.mock.calls.map(([, , written]) => written))).toEqual(new Set([name]));
    const [alertRow, key, message] = w.host.alertChief.mock.calls[0]!;
    expect(alertRow.thread_id).toBe("W1"); // the reviewer's row does not exist before the launch: the worker's names the same Chief
    expect(alertRow.chief_thread_id).toBe("chief");
    expect(key).toBe(`${name.replace(/\.md$/, "")}:W1`);
    containsAll(message, name, "Error: disk full");
    expect(w.host.logError).not.toHaveBeenCalled();
    expect(out).toMatchObject({ threadId: w.reviewerLaunch()!.id, created: true });
    expect(w.targetRows(w.reviewerLaunch()!.id)).toHaveLength(1);
    // The prompt inlines the very text that failed to be written, once, under its own heading, and names no file.
    const prompt: string = w.reviewerLaunch()!.args.prompt;
    const [written] = w.host.writeArtifact.mock.calls.map(([, , , content]) => content as string);
    expect(prompt.endsWith(`\n\n## review-context.md\n${written!.replace(/\n$/, "")}`)).toBe(true);
    expect(prompt.split("## review-context.md\n")).toHaveLength(2);
    expect(prompt).not.toMatch(ATTEMPT_CONTEXT);
  });

  test("a write that throws synchronously is a failed attempt", async () => {
    const w = withHead();
    failContext(w, () => { throw new Error("sync disk"); });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

    const run = w.review.startReview(w.chief, "W1");
    await vi.advanceTimersByTimeAsync(3_000);
    const out = await run;

    expect(w.host.writeArtifact).toHaveBeenCalledTimes(3);
    containsAll(w.host.alertChief.mock.calls[0]![2], nameOf(w), "Error: sync disk");
    expect(out).toMatchObject({ threadId: w.reviewerLaunch()!.id, created: true });
    expect(w.managedSpawn.launch).toHaveBeenCalledTimes(1);
  });

  test("one failed attempt that then succeeds writes once, sends no alert, and names the path", async () => {
    const w = withHead();
    let calls = 0;
    w.host.writeArtifact.mockImplementation(async (threadId, projectId, name, _content, hostId) => {
      if (++calls === 1) throw new Error("blip");
      return `/data/${hostId}/chief/${projectId}/${threadId}/${name}`;
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

    const run = w.review.startReview(w.chief, "W1");
    await vi.advanceTimersByTimeAsync(1_000);
    await run;

    expect(w.host.writeArtifact).toHaveBeenCalledTimes(2);
    expect(w.host.alertChief).not.toHaveBeenCalled();
    expect(w.reviewerLaunch()!.args.prompt).toContain(`\`/data/host_proj/chief/proj/W1/${nameOf(w)}\``);
    expect(w.reviewerLaunch()!.args.prompt).not.toContain("## review-context.md");
  });

  test.each([
    ["rejects", () => Promise.reject(new Error("chief down"))],
    ["throws synchronously", () => { throw new Error("chief down"); }],
  ])("a Chief alert that %s is logged with the original message, never thrown", async (_name, fail) => {
    const w = withHead();
    failContext(w);
    w.host.alertChief.mockImplementation(fail as any);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

    const run = w.review.startReview(w.chief, "W1");
    await vi.advanceTimersByTimeAsync(3_000);
    const out = await run;

    expect(w.host.alertChief).toHaveBeenCalledTimes(1);
    expect(w.host.logError).toHaveBeenCalledTimes(1);
    containsAll(w.host.logError.mock.calls[0]![0], nameOf(w), "Error: disk full", "Error: chief down");
    expect(out).toMatchObject({ threadId: w.reviewerLaunch()!.id, created: true });
    expect(w.managedSpawn.launch).toHaveBeenCalledTimes(1);
  });

  test("a branch review has no context: nothing is written, and the prompt has no read line and no inline section", async () => {
    const w = world({ projectPath: "/checkout", heads: { [pr(9)]: headOf("feature/from-head") } });

    await w.review.startBranchReview(w.chief, { pullRequest: pr(9) });

    expect(w.host.writeArtifact).not.toHaveBeenCalled();
    expect(w.host.writeFile).not.toHaveBeenCalled();
    expect(w.reviewerLaunch()!.args.prompt).not.toMatch(ATTEMPT_CONTEXT);
    expect(w.reviewerLaunch()!.args.prompt).not.toContain("## review-context.md");
  });
});

/** A temp repo: `lib.ts` on main defines 20 helpers; the feature commit adds `use.ts` calling each, so a slice has 20 definition pointers. */
async function sliceRepo() {
  const dir = await mkdtemp(join(tmpdir(), "review-start-repo-"));
  disposals.push(() => rm(dir, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd: dir, encoding: "utf8" }).trim();
  const names = Array.from({ length: 20 }, (_, i) => `helperAlpha${String(i + 1).padStart(2, "0")}`);
  git("init", "-q", "-b", "main");
  await writeFile(join(dir, "lib.ts"), `${names.map((name) => `export function ${name}() {}`).join("\n")}\n`);
  git("add", "."); git("commit", "-q", "-m", "base");
  git("update-ref", "refs/remotes/origin/main", "HEAD"); // so origin/main resolves with no remote
  git("checkout", "-q", "-b", "feature");
  await writeFile(join(dir, "use.ts"), `${names.map((name) => `${name}();`).join("\n")}\n`);
  git("add", "."); git("commit", "-q", "-m", "feature");
  return { dir, sha: git("rev-parse", "HEAD") };
}

/** The pointer lines each target's `### …` block renders under `## Impact slice`, in order. */
function sliceSection(context: string) {
  expect(context).toContain("## Impact slice");
  return context.slice(context.indexOf("## Impact slice")).split("\n\n## ")[0]!;
}

function pointersPerTarget(context: string) {
  const section = sliceSection(context);
  // A single target has no `### …` heading: the whole section is its block.
  return section.split(/^### /m).slice(section.includes("\n### ") ? 1 : 0).map((block) => block.split("\n").filter((line) => /^- `[^`]+:\d+`/.test(line)).length);
}

describe("budget: one 30-entry allowance across the targets", () => {
  async function planOf(count: number) {
    const { dir, sha } = await sliceRepo();
    const heads = Object.fromEntries(Array.from({ length: count }, (_, i) => [pr(i + 1), headOf(`feature/t${i + 1}`, sha)]));
    const w = world({ projectPath: dir, heads });
    for (let i = 1; i <= count; i++) w.worker(`W${i}`, { prUrl: pr(i), branch: `feature/t${i}` });
    w.covering(Array.from({ length: count }, (_, i) => `W${i + 1}`));
    return w;
  }

  test("3 targets: each gets 10 and the context renders 30 pointers in all", async () => {
    const w = await planOf(3);
    await w.review.startReview(w.chief, "W1");
    const counts = pointersPerTarget(w.contexts()[0]);
    expect(counts).toEqual([10, 10, 10]);
    expect(counts.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(30);
  }, 60_000);

  test("7 targets: each asks 5, six use the 30 entries, the seventh gets none and states them omitted", async () => {
    const w = await planOf(7);
    await w.review.startReview(w.chief, "W1");
    const [context] = w.contexts();
    const counts = pointersPerTarget(context);
    expect(counts).toEqual([5, 5, 5, 5, 5, 5, 0]);
    expect(counts.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(30);
    const seventh = context.split(/^### /m).find((block: string) => block.startsWith("feature/t7 (worker W7)"))!;
    expect(seventh).toMatch(/\b20\b/); // the omitted count
  }, 60_000);

  test("a slice that finished stays final while a later cleanup hangs", async () => {
    // impactSlice runs no git step after onReady (only fs cleanup, plus a guideline lookup started before it), so the
    // plan's "late git step" variant has nothing to hang; a hanging cleanup is the closest late failure there is.
    const { dir, sha } = await sliceRepo();
    const w = world({ projectPath: dir, heads: { [pr(1)]: headOf("feature/t1", sha) } });
    w.worker("W1", { prUrl: pr(1), branch: "feature/t1" });
    fsHook.rm = () => new Promise(() => undefined);

    await w.review.startReview(w.chief, "W1"); // real timers: it must not wait for the cleanup or the 30 s deadline

    expect(pointersPerTarget(w.contexts()[0])).toEqual([20]);
  }, 20_000);
});

describe("branch review: a branch or pull request no worker owns", () => {
  test("a pull request resolves to its head's branch; a second call reuses the review", async () => {
    const w = world({ projectPath: "/checkout", heads: { [pr(9)]: headOf("feature/from-head") } });

    const out = await w.review.startBranchReview(w.chief, { pullRequest: pr(9) });

    expect(w.forge.head).toHaveBeenCalledWith(pr(9), "/checkout");
    expect(out).toEqual({ threadId: "R1", title: "Review · feature/from-head", created: true, reply: "Started “Review · feature/from-head” in thread R1." });
    expect(w.reviewerLaunch()!.args.environment).toEqual({ type: "host", hostId: "host_proj", workspace: { type: "managed-worktree", baseBranch: { kind: "named", name: "feature/from-head" } } });
    expect(w.row("R1")).toMatchObject({ role: "reviewer", worker_thread_id: null, branch: "feature/from-head", pr_url: pr(9) });
    expect(await w.review.startBranchReview(w.chief, { pullRequest: pr(9) })).toMatchObject({ threadId: "R1", created: false, reply: "Using existing “Review · feature/from-head” in thread R1." });
    expect(w.managedSpawn.launch).toHaveBeenCalledTimes(1);
  });

  test("a pull request the forge will not answer is reviewed under its own reference as the branch", async () => {
    const w = world();
    const out = await w.review.startBranchReview(w.chief, { pullRequest: pr(9) });
    expect(out.title).toBe(`Review · ${pr(9)}`);
    expect(w.reviewerLaunch()!.args.environment.workspace.baseBranch).toEqual({ kind: "named", name: pr(9) });
    expect(w.row("R1")).toMatchObject({ branch: pr(9), pr_url: pr(9) });
  });

  test("a branch given directly is not looked up on the forge", async () => {
    const w = world();
    const out = await w.review.startBranchReview(w.chief, { branch: "feature/x" });
    expect(out.reply).toBe("Started “Review · feature/x” in thread R1.");
    expect(w.forge.head).not.toHaveBeenCalled();
    expect(w.row("R1").pr_url).toBeNull();
  });

  test("a branch a live worker carries is refused after the forge head is read and before any prepare or launch", async () => {
    const w = world({ heads: { [pr(9)]: headOf("feature/owned") } });
    w.worker("W1", { branch: "feature/owned" });

    await expect(w.review.startBranchReview(w.chief, { pullRequest: pr(9) })).rejects.toThrow("Branch feature/owned is owned by worker W1: use chief_review (workerThreadId: W1).");

    expect(w.forge.head).toHaveBeenCalledTimes(1);
    expect(w.managedSpawn.prepare).not.toHaveBeenCalled();
    expect(w.managedSpawn.launch).not.toHaveBeenCalled();
  });
});

describe("lens helpers: a first gate review offers one helper per written lens file", () => {
  const LENS_IDS = loadLenses().map((lens) => lens.id);
  /** Helper files go to Chief's data folder under `review-<report number>/<attempt id>/`; the names are given relative to that folder. */
  const ATTEMPT = /^review-\d+\/[0-9a-f]{8}\//;
  const helperNames = (w: ReturnType<typeof world>) => w.host.writeArtifact.mock.calls.map(([, , name]) => name.replace(ATTEMPT, "")).filter((name) => name.startsWith("review-helper-"));
  const artifactOf = (w: ReturnType<typeof world>, name: string) => w.host.writeArtifact.mock.calls.find(([, , written]) => written.endsWith(`/${name}`))?.[3] as string | undefined;
  /** The absolute attempt folder the prompt must name for worker W1 on project `proj`, as the reviewer's host returned it. */
  const folderOf = (w: ReturnType<typeof world>, host = "host_proj") => {
    const folders = new Set(w.host.writeArtifact.mock.calls.map(([, , name]) => name.slice(0, name.lastIndexOf("/"))));
    expect(folders.size).toBe(1);
    return `/data/${host}/chief/proj/W1/${[...folders][0]}`;
  };
  const spawnLines = (prompt: string) => prompt.split("\n").filter(isSpawnLine);
  const pinnedOne = (w: ReturnType<typeof world>) => w.worker("W1", { prUrl: pr(1), branch: "feature/one" });
  const heads1 = { [pr(1)]: headOf("feature/one") };

  test("every lens gets a helper file after review-context.md and before the launch, on the reviewer's host, and one spawn line with its literal path", async () => {
    const w = world({ heads: heads1 });
    w.host.projectHost.mockResolvedValue("host_reviewer");
    pinnedOne(w);

    await w.review.startReview(w.chief, "W1");

    expect(LENS_IDS).toHaveLength(4);
    const folder = folderOf(w, "host_reviewer");
    const relFolder = folder.slice(folder.indexOf("review-"));
    expect(w.events).toEqual([`artifact:${relFolder}/review-context.md`, ...LENS_IDS.map((id) => `artifact:${relFolder}/review-helper-${id}.md`), "launch:reviewer"]);
    expect(w.host.writeArtifact.mock.calls.map(([, , , , hostId]) => hostId)).toEqual(Array(5).fill("host_reviewer"));
    const lines = spawnLines(w.reviewerLaunch()!.args.prompt);
    expect(lines).toHaveLength(4);
    for (const id of LENS_IDS) expect(lines.filter((line) => line.includes(`--prompt-file "${folder}/review-helper-${id}.md"`))).toHaveLength(1);
    for (const line of lines) containsAll(line, NOTIFICATIONS_OFF, SPAWN_PREFIX);
  });

  test("a rejected helper draw fails the launch with its error and refunds the reviewer pick; no fallback, no reviewer row", async () => {
    const refundPoolModels = vi.fn();
    const w = world({ heads: heads1, drawHelperModels: async () => { throw new Error("pool cooling"); }, refundPoolModels });
    pinnedOne(w);
    await expect(w.review.startReview(w.chief, "W1")).rejects.toThrow(/could not start its reviewer: Error: pool cooling\. Call chief_review again/);
    const prepared = await w.managedSpawn.prepare.mock.results[0]!.value;
    expect(refundPoolModels).toHaveBeenCalledTimes(1);
    expect(refundPoolModels.mock.calls[0]![0]).toEqual([prepared.execution]);
    expect(refundPoolModels.mock.calls[0]![0][0]).toBe(prepared.execution);
    expect(w.managedSpawn.launch).not.toHaveBeenCalled();
    expect(w.db.prepare(`SELECT 1 FROM managed_threads WHERE role='reviewer'`).get()).toBeUndefined();
  });

  test("a failed launch refunds the reviewer pick and every helper pick; a successful one refunds nothing", async () => {
    const refundPoolModels = vi.fn();
    const helpers = LENS_IDS.map((id) => ({ providerId: "codex", model: id }));
    const w = world({ heads: heads1, drawHelperModels: async () => helpers, refundPoolModels });
    pinnedOne(w);
    w.managedSpawn.launch.mockRejectedValueOnce(new Error("spawn down"));
    await expect(w.review.startReview(w.chief, "W1")).rejects.toThrow(/could not start its reviewer: Error: spawn down/);
    const prepared = await w.managedSpawn.prepare.mock.results[0]!.value;
    expect(refundPoolModels.mock.calls).toEqual([[[prepared.execution, ...helpers]]]);
    await w.review.startReview(w.chief, "W1");
    expect(refundPoolModels).toHaveBeenCalledTimes(1);
  });

  test("a failed branch review launch refunds its reviewer pick", async () => {
    const refundPoolModels = vi.fn();
    const w = world({ refundPoolModels });
    w.managedSpawn.launch.mockRejectedValueOnce(new Error("spawn down"));
    await expect(w.review.startBranchReview(w.chief, { branch: "feature/z" })).rejects.toThrow("spawn down");
    const prepared = await w.managedSpawn.prepare.mock.results[0]!.value;
    expect(refundPoolModels.mock.calls).toEqual([[[prepared.execution]]]);
  });

  // The helper context is the slice and guideline sections of review-context.md; the targets are read back from the file and checked for their parts.
  const helperContextOf = (context: string) => context.split("\n\n").filter((section) => /^## (Impact slice|Guideline files)\n/.test(section)).join("\n\n");
  const targetsOf = (file: string) => file.slice(file.indexOf("## Targets\n") + 11, file.indexOf("\n\n## Lens: "));

  test("each helper file is the lens-only helper prompt: targets, lens and helper context, never the launched prompt", async () => {
    const w = world({ heads: heads1 });
    pinnedOne(w);

    await w.review.startReview(w.chief, "W1");

    const launched: string = w.reviewerLaunch()!.args.prompt;
    const plain = launched.slice(0, launched.indexOf("\n## Review helpers\n"));
    const helperContext = helperContextOf(w.contexts()[0]!.replace(/\n$/, ""));
    const lenses = loadLenses();
    for (const lens of lenses) {
      const file = artifactOf(w, `review-helper-${lens.id}.md`)!;
      const targets = targetsOf(file);
      containsAll(targets, pr(1), headOf("feature/one").sha);
      expect(targets).not.toContain("git fetch");
      expect(file.startsWith(helperPrompt({ targets, context: "", slice: false, lens, offered: lenses }))).toBe(true);
      expect(file.endsWith(`${helperContext}\n`)).toBe(true);
      expect(file).not.toContain(plain);
    }
  });

  test("a helper file whose write fails 3 times: one alert, only that lens leaves the offer, and the reviewer still launches", async () => {
    const w = world({ heads: heads1 });
    pinnedOne(w);
    const failed = LENS_IDS[1]!;
    w.host.writeArtifact.mockImplementation(async (threadId, projectId, name, _content, hostId) => {
      if (name.endsWith(`review-helper-${failed}.md`)) throw new Error("disk full");
      return `/data/${hostId}/chief/${projectId}/${threadId}/${name}`;
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const run = w.review.startReview(w.chief, "W1");
    await vi.advanceTimersByTimeAsync(12_000);
    await run;

    expect(helperNames(w).filter((name) => name === `review-helper-${failed}.md`)).toHaveLength(3);
    expect(w.host.alertChief).toHaveBeenCalledTimes(1);
    expect(w.host.alertChief.mock.calls[0]![1]).toMatch(new RegExp(`/review-helper-${failed}:W1$`));
    expect(w.managedSpawn.launch).toHaveBeenCalledTimes(1);
    const lines = spawnLines(w.reviewerLaunch()!.args.prompt);
    expect(lines).toHaveLength(3);
    expect(lines.some((line) => line.includes(`review-helper-${failed}.md`))).toBe(false);
  });

  test("a failed helper write leaves that lens out of every written helper file's other offered lenses", async () => {
    const w = world({ heads: heads1 });
    pinnedOne(w);
    const lenses = loadLenses();
    const failed = lenses[1]!;
    w.host.writeArtifact.mockImplementation(async (threadId, projectId, name, _content, hostId) => {
      if (name.endsWith(`review-helper-${failed.id}.md`)) throw new Error("disk full");
      return `/data/${hostId}/chief/${projectId}/${threadId}/${name}`;
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const run = w.review.startReview(w.chief, "W1");
    await vi.advanceTimersByTimeAsync(12_000);
    await run;
    for (const lens of lenses.filter((lens) => lens !== failed)) {
      const files = w.host.writeArtifact.mock.calls.filter(([, , name]) => name.endsWith(`review-helper-${lens.id}.md`)).map(([, , , content]) => content);
      const offered = lenses.filter((other) => other !== failed);
      expect(files.at(-1)!.trimEnd()).toBe(helperPrompt({ targets: targetsOf(files.at(-1)!), context: helperContextOf(w.contexts()[0]!.replace(/\n$/, "")), slice: files.at(-1)!.includes("## Impact slice"), lens, offered }));
    }
  });

  test("an initial write failure then a rewrite failure: every launched helper's last file offers exactly the other launched lenses", async () => {
    const w = world({ heads: heads1 });
    pinnedOne(w);
    const lenses = loadLenses();
    const [first, second] = [lenses[0]!.id, lenses[1]!.id];
    const tries = new Map<string, number>();
    w.host.writeArtifact.mockImplementation(async (threadId, projectId, name, _content, hostId) => {
      const id = lenses.find((lens) => name.endsWith(`review-helper-${lens.id}.md`))?.id;
      if (id) tries.set(id, (tries.get(id) ?? 0) + 1);
      // `first` never writes; `second` writes once, then every rewrite fails.
      if (id === first || (id === second && tries.get(id)! > 1)) throw new Error("disk full");
      return `/data/${hostId}/chief/${projectId}/${threadId}/${name}`;
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const run = w.review.startReview(w.chief, "W1");
    await vi.advanceTimersByTimeAsync(60_000);
    await run;

    const lines = spawnLines(w.reviewerLaunch()!.args.prompt);
    const launched = lenses.filter((lens) => lines.some((line) => line.includes(`review-helper-${lens.id}.md`)));
    expect(launched.map((lens) => lens.id)).toEqual(lenses.slice(2).map((lens) => lens.id));
    for (const lens of launched) {
      const file = w.host.writeArtifact.mock.calls.filter(([, , name]) => name.endsWith(`review-helper-${lens.id}.md`)).at(-1)![3] as string;
      // The header is the file's first block; the loaded lens names are the vocabulary, so no prompt sentence or punctuation is assumed.
      const header = file.slice(0, file.indexOf("\n\n"));
      const others = lenses.filter((other) => other !== lens && header.includes(other.name));
      expect(others.map((other) => other.id)).toEqual(launched.filter((other) => other !== lens).map((other) => other.id));
    }
  });

  // Contract: a reviewer and its helpers get Chief's mode exactly when permissionModeFor resolves one; omitted deps spawn as before.
  test.each([
    ["a declared mode", async () => "full" as const, "full"],
    ["an undeclared mode", async () => null, null],
    ["no permissionModeFor dep", undefined, null],
  ])("%s: gate reviewer spawn mode and helper flags", async (_name, permissionModeFor, mode) => {
    const w = world({ heads: heads1, permissionModeFor });
    pinnedOne(w);
    await w.review.startReview(w.chief, "W1");
    const launch = w.reviewerLaunch()!;
    const lines = spawnLines(launch.args.prompt);
    expect(lines).toHaveLength(4);
    if (mode) {
      expect(launch.args.extra).toEqual({ permissionMode: mode });
      for (const line of lines) expect(line).toContain(`--permission-mode ${mode}`);
    } else {
      expect(launch.args.extra ?? {}).not.toHaveProperty("permissionMode");
      for (const line of lines) expect(line).not.toContain("--permission-mode");
    }
  });

  test.each([["full" as const], [null]])("a branch reviewer gets mode %s exactly as permissionModeFor resolves it", async (mode) => {
    const w = world({ permissionModeFor: async () => mode });
    await w.review.startBranchReview(w.chief, { branch: "feature/x" });
    const extra = w.reviewerLaunch()!.args.extra ?? {};
    if (mode) expect(extra).toEqual({ permissionMode: mode }); else expect(extra).not.toHaveProperty("permissionMode");
  });

  test("a failed context write with written helper files: each helper holds its helper context once and no review-context.md block", async () => {
    const w = world({ heads: heads1 });
    pinnedOne(w);
    w.host.writeArtifact.mockImplementation(async (threadId, projectId, name, _content, hostId) => {
      if (name.endsWith("/review-context.md")) throw new Error("disk full");
      return `/data/${hostId}/chief/${projectId}/${threadId}/${name}`;
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const run = w.review.startReview(w.chief, "W1");
    await vi.advanceTimersByTimeAsync(12_000);
    await run;

    const launched: string = w.reviewerLaunch()!.args.prompt;
    const plain = launched.slice(0, launched.indexOf("\n## Review helpers\n"));
    const helperContext = helperContextOf(plain.slice(plain.indexOf("## review-context.md\n") + 21));
    expect(helperContext).toContain("## Impact slice");
    expect(spawnLines(launched)).toHaveLength(4);
    for (const lens of loadLenses()) {
      const file = artifactOf(w, `review-helper-${lens.id}.md`)!;
      expect(file).not.toContain(plain);
      expect(file).not.toContain("## review-context.md");
      expect(file.split(helperContext)).toHaveLength(2);
    }
  });

  test("a branch review writes no helper file and gets no helper section", async () => {
    const w = world({ heads: { [pr(9)]: headOf("feature/from-head") }, projectPath: "/checkout" });

    await w.review.startBranchReview(w.chief, { pullRequest: pr(9) });

    expect(w.host.writeArtifact).not.toHaveBeenCalled();
    expect(spawnLines(w.reviewerLaunch()!.args.prompt)).toEqual([]);
  });

  test("a pinned reviewer model reaches every spawn line; an empty execution adds no model flag", async () => {
    const pinned = world({ heads: heads1 });
    pinned.managedSpawn.prepare.mockResolvedValue({ execution: { providerId: "prov", model: "mod", reasoningLevel: "high" }, sectionId: "section" });
    pinnedOne(pinned);
    const plain = world({ heads: heads1 });
    pinnedOne(plain);

    await pinned.review.startReview(pinned.chief, "W1");
    await plain.review.startReview(plain.chief, "W1");

    const flags = modelFlags({ providerId: "prov", model: "mod", reasoningLevel: "high" })[0]!;
    for (const line of spawnLines(pinned.reviewerLaunch()!.args.prompt)) expect(line).toContain(flags);
    const plainLines = spawnLines(plain.reviewerLaunch()!.args.prompt);
    expect(plainLines).toHaveLength(spawnLines(pinned.reviewerLaunch()!.args.prompt).length);
    // The plain line is the pinned line minus the vocabulary's model flags; only the per-review folder differs.
    plainLines.forEach((line, i) => expect(spawnLines(pinned.reviewerLaunch()!.args.prompt)[i]!.replace(` ${flags}`, "").split(" ").length).toBe(line.split(" ").length));
    for (const line of plainLines) for (const value of ["prov", "mod", "high"]) expect(line.split(" ")).not.toContain(value);
  });
});

// Wave 1 contracts (plan-1.md "Contracts to verify") through startReview: the doubles are the forge, the host and spawn; the project checkout is a real
// temporary Git repository wherever a slice is read, and the only thing stubbed inside Git is a lookup the test asks to fail (a `git` shim on PATH).
const GIT_ENV: NodeJS.ProcessEnv = {
  ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null",
  GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com",
};
const hasLine = (text: string, line: string) => text.split("\n").includes(line);
const NATIVE = nativeLines();
const nativeOf = (prompt: string) => hasLine(prompt, NATIVE.full) ? "full" : hasLine(prompt, NATIVE.noReshape) ? "no-reshape" : "none";

type RepoApi = { dir: string; git: (...args: string[]) => string; put: (path: string, content: string | Buffer) => void; commit: (message: string) => string };
/** `main` holds src/app.ts and `baseFiles`; origin/main points at it; `onFeature` makes the commits of branch `feature`. */
async function repoWith(baseFiles: Record<string, string | Buffer>, onFeature: (repo: RepoApi) => void) {
  const dir = mkdtempSync(join(tmpdir(), "review-start-wave1-"));
  disposals.push(() => rm(dir, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, env: GIT_ENV, encoding: "utf8" }).trim();
  const put = (path: string, content: string | Buffer) => { mkdirSync(dirname(join(dir, path)), { recursive: true }); writeFileSync(join(dir, path), content); };
  const commit = (message: string) => { git("add", "-A"); git("commit", "-q", "-m", message); return git("rev-parse", "HEAD"); };
  git("init", "-q", "-b", "main");
  git("config", "core.fileMode", "true");
  git("config", "commit.gpgsign", "false");
  put("src/app.ts", "export const app = 1;\n");
  for (const [path, content] of Object.entries(baseFiles)) put(path, content);
  const base = commit("base");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  git("checkout", "-q", "-b", "feature");
  onFeature({ dir, git, put, commit });
  return { dir, git, base, sha: git("rev-parse", "HEAD") };
}

/** Starts the review of W1 (pull request 1, head `repo.sha`) and returns what the reviewer was launched with. */
async function reviewOf(repo: { dir: string; sha: string } | null, over: { waves?: PlanWave[]; kind?: string; planWave?: number; env?: NodeJS.ProcessEnv; skip?: string } = {}) {
  const w = world({ projectPath: repo?.dir ?? null, heads: { [pr(1)]: headOf("feature/one", repo?.sha) }, waves: over.waves, gitEnv: over.env });
  if (over.skip) w.host.checkoutSkip.mockResolvedValue(over.skip);
  w.worker("W1", { prUrl: pr(1), branch: "feature/one", kind: over.kind, planWave: over.planWave });
  const out = await w.review.startReview(w.chief, "W1");
  return { w, out, prompt: w.reviewerLaunch()!.args.prompt as string, context: w.contexts()[0] as string | undefined };
}

describe("impact slice base of a stacked or branch-based plan wave", () => {
  // `main` is origin/HEAD; `develop` (origin/develop) adds src/parent.test.ts on top of it; branch feature/one adds src/x.ts on top of develop.
  // The impact-slice header of review-context.md names the base the slice used.
  async function stackedRepo() {
    const repo = await repoWith({}, (r) => {
      r.put("src/parent.test.ts", "export const parent = 1;\n"); r.commit("parent");
      r.git("update-ref", "refs/remotes/origin/develop", "HEAD");
      r.put("src/x.ts", "export const x = 1;\n"); r.commit("feature");
      r.git("update-ref", "refs/remotes/origin/feature/one", "HEAD");
    });
    repo.git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
    return repo;
  }
  // The gate always pins a head, so the slice base is the pinned head's base; a plan base never replaces it.
  test("a pinned head is sliced against origin/<head.base>, whatever the plan base says", async () => {
    const repo = await stackedRepo();
    const slice = async (base: string) => {
      const w = world({ projectPath: repo.dir, heads: { [pr(1)]: { branch: "feature/one", sha: repo.sha, base } }, planBaseOf: () => ({ base: "main" }) });
      w.worker("W1", { prUrl: pr(1), branch: "feature/one" });
      await w.review.startReview(w.chief, "W1");
      return w.contexts()[0] as string;
    };
    expect(await slice("develop")).toContain("with origin/develop,");
    expect(await slice("main")).toContain("with origin/main,");
  }, 60_000);
});

describe("plan wave flags choose the native-design check", () => {
  const plan = (...waves: Array<Omit<PlanWave, "path">>): PlanWave[] => waves.map((wave, index) => ({ path: `/p/plan-${index + 1}.md`, ...wave }));
  const nativeFor = async (waves: PlanWave[]) => nativeOf((await reviewOf(null, { waves, planWave: waves.length ? 1 : undefined })).prompt);

  // Contract: `feature && reshape` is the base line; `feature && !reshape` loses the two reshape parts; `!feature` renders none. A legacy wave (no `feature` key)
  // counts as a feature and a reshape; a design wave never counts as a legacy implementation wave.
  // Regression: treating a missing key as false drops the check on every plan made before the flag; treating the test wave as an implementation wave adds the reshape sentences.
  test.each<[string, Array<Omit<PlanWave, "path">>, string]>([
    ["a legacy plan, no feature key anywhere", [{}], "full"],
    ["feature: true and reshape: true", [{ feature: true, reshape: true }], "full"],
    ["feature: true only: the two reshape parts go", [{ feature: true, reshape: false }], "no-reshape"],
    ["feature: true without a reshape key", [{ feature: true }], "no-reshape"],
    ["feature: false only: none renders", [{ feature: false, reshape: false }], "none"],
    ["feature: false and reshape: true: none renders", [{ feature: false, reshape: true }], "none"],
    ["a design wave with no keys before a feature wave", [{ design: true }, { feature: true, dependsOn: [1] }], "no-reshape"],
    ["one feature wave among feature: false waves", [{ feature: false }, { feature: true, dependsOn: [1] }], "no-reshape"],
    ["a reshape wave and a feature wave in one chain", [{ feature: false, reshape: true }, { feature: true, dependsOn: [1] }], "full"],
    ["a legacy wave next to feature: false waves", [{ feature: false, reshape: false }, { dependsOn: [1] }], "full"],
    ["unplanned work (no plan waves)", [], "no-reshape"],
  ])("%s -> %s", async (_name, waves, expected) => {
    expect(await nativeFor(plan(...waves))).toBe(expected);
  });

  test("a plan review of two workers renders the same split", async () => {
    const waves = plan({ feature: false }, { feature: false, dependsOn: [1] });
    const w = world({ waves, heads: { [pr(1)]: headOf("feature/one"), [pr(2)]: headOf("feature/two", SHA_A) } });
    w.worker("W1", { prUrl: pr(1), branch: "feature/one", planWave: 1 });
    w.worker("W2", { prUrl: pr(2), branch: "feature/two", planWave: 2 });
    w.covering(["W1", "W2"]);
    await w.review.startReview(w.chief, "W1");
    expect(nativeOf(w.reviewerLaunch()!.args.prompt)).toBe("none");
  });
});

describe("acceptedGaps through the review starters", () => {
  const GAPS = "No device run: Chief accepts the simulator evidence.";
  const block = ["## Accepted gaps (Manual Verification)", GAPS];

  test("a worker review: absent renders nothing, present renders one block right after the focus line", async () => {
    const w = world({ heads: { [pr(1)]: headOf("feature/one") } });
    w.worker("W1", { prUrl: pr(1), branch: "feature/one" });
    await w.review.startReview(w.chief, "W1", "the discount path");
    const absent: string = w.reviewerLaunch()!.args.prompt;
    expect(absent).not.toContain("Accepted gaps");

    const given = world({ heads: { [pr(1)]: headOf("feature/one") } });
    given.worker("W1", { prUrl: pr(1), branch: "feature/one" });
    await given.review.startReview(given.chief, "W1", "the discount path", GAPS);
    const prompt: string = given.reviewerLaunch()!.args.prompt;
    const lines = prompt.split("\n");
    const at = lines.findIndex((line) => line.includes("the discount path"));
    expect(lines.slice(at + 1, at + 3)).toEqual(block);
    expect(prompt.split("## Accepted gaps (Manual Verification)")).toHaveLength(2);
    // Nothing else of the prompt moved: dropping the block gives the prompt without gaps (the attempt folder differs by its id).
    const same = (text: string) => text.replace(/review-(\d+)\/[0-9a-f]{8}\//g, "review-$1/<attempt>/");
    expect(same(prompt.split("\n").filter((_, index) => index < at + 1 || index >= at + 4).join("\n"))).toBe(same(absent));
  });

  test("a branch review carries the same block, and no block without it", async () => {
    const w = world();
    await w.review.startBranchReview(w.chief, { branch: "feature/x" }, "the discount path", GAPS);
    const lines = (w.reviewerLaunch()!.args.prompt as string).split("\n");
    expect(lines.slice(lines.findIndex((line) => line.includes("the discount path")) + 1).slice(0, 2)).toEqual(block);

    const plain = world();
    await plain.review.startBranchReview(plain.chief, { branch: "feature/y" }, "the discount path");
    expect(plain.reviewerLaunch()!.args.prompt).not.toContain("Accepted gaps");
  });
});
