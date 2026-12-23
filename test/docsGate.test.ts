import { afterEach, describe, expect, test, vi } from "vitest";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { approvePlan, delegate, disposeAll, execFileMock, status, wave } from "./harness";
import { PR, type World, git, world } from "./docsGateWorld";
import * as sdkTesting from "@get-bb/plugin-sdk/testing";
import { provideSdk } from "./sdk";
import { READY, delegateWave, passGate, readyIdle, refusal, report, workerOn } from "./flowHelpers";

provideSdk(sdkTesting);
vi.mock("node:child_process", async () => (await import("./execMock")).childProcessMock());
afterEach(disposeAll);

// Contracts C7, C8, C9 (plan wave 1, "Only the Spec Writer edits docs/ everywhere"), through the real `chief_complete` tool and `markComplete`.
// The project path is a real clone with a bare origin; git runs for real (recorded), gh answers from a stub. Source of truth: docs/specs/plan-chains.md, "Docs Ownership".
describe("skipReview docs/ ownership gate", () => {
  /** The unplanned task chain W (worker) -> S (implementation-lane Spec Writer) -> F (worker): S is a Spec Writer of F's task. */
  async function chain(w: World) {
    const first = await w.worker("Fix checkout totals");
    const writer = await w.worker("Docs for totals", { replaces: first, kind: "spec-writer" });
    const fix = await w.worker("Finish totals", { replaces: writer, kind: "worker" });
    return { first, writer, fix };
  }

  test("C7: a docs/ commit with no trailer refuses skipReview, lists the commit and the three routes, and leaves the worker running", async () => {
    const w = await world();
    const id = await w.worker("Fix checkout totals");
    const offending = await w.commit("docs/specs/totals.md", "docs: totals by a worker");
    const message = await refusal(w.call("chief_complete", { threadId: id, skipReview: "small change" }));
    expect(message).toContain(`${offending.slice(0, 9)} docs: totals by a worker (docs/specs/totals.md)`);
    expect(message).toContain("the branch has docs/ commits no Spec Writer of this task is recorded on");
    expect(message).toContain(`chief_review (workerThreadId: ${id})`);
    expect(message).toContain(`replaces: ${id}, kind: spec-writer)`);
    expect(message).toContain("override with your reason");
    expect(w.rowState(id)).not.toBe("complete");
  });

  test("C7: the repair route runs end to end: refused, a writer correction (trailer) still refused, then a passed gate completes without skipReview", async () => {
    const w = await world();
    const first = await w.worker("Fix checkout totals");
    const offending = await w.commit("docs/specs/totals.md", "docs: totals by a worker");
    expect(await refusal(w.call("chief_complete", { threadId: first, skipReview: "small change" }))).toContain(offending.slice(0, 9));
    // Chief takes the advertised route: a Spec Writer (replacing the worker), whose correction commit carries its trailer; a worker then follows.
    const writer = await w.worker("Docs for totals", { replaces: first, kind: "spec-writer" });
    const correction = await w.commit("docs/specs/totals.md", "docs: correct the totals spec", writer);
    const fix = await w.worker("Finish totals", { replaces: writer, kind: "worker" });
    // History is append-only: the correction does not cure the offending commit, only the offending commit is named.
    const again = await refusal(w.call("chief_complete", { threadId: fix, skipReview: "small change" }));
    expect(again).toContain(offending.slice(0, 9));
    expect(again).not.toContain(correction.slice(0, 9));
    expect(w.rowState(fix)).not.toBe("complete");
    // A passed review gate is the cure: chief_complete without skipReview runs no docs check and completes.
    await passGate(w.state, w.chief.threadId, fix);
    w.gitCalls.length = 0;
    const done = await w.call("chief_complete", { threadId: fix });
    expect(done).toContain("complete");
    expect(w.rowState(fix)).toBe("complete");
    expect(w.docsReads()).toEqual([]);
  });

  test.each([
    ["a worker row", async (w: World) => {
      const { first, fix } = await chain(w);
      return { subject: fix, trailer: first };
    }],
    ["a Spec Writer of another task", async (w: World) => {
      const other = await w.worker("Another task", { branch: "other" });
      const foreign = await w.worker("Docs for the other task", { replaces: other, kind: "spec-writer", branch: "other" });
      return { subject: await w.worker("Task under test"), trailer: foreign };
    }],
  ])("C7: a trailer naming %s is not a Spec Writer of this task: refused", async (_label, arrange) => {
    const w = await world();
    const { subject, trailer } = await arrange(w);
    const offending = await w.commit("docs/specs/x.md", "docs: tagged by someone else", trailer);
    expect(await refusal(w.call("chief_complete", { threadId: subject, skipReview: "small change" }))).toContain(offending.slice(0, 9));
  });

  test("C8: every docs/ commit names a Spec Writer of this task: skipReview succeeds with no note", async () => {
    const w = await world();
    const { writer, fix } = await chain(w);
    await w.commit("docs/specs/a.md", "docs: first", writer);
    await w.commit("docs/specs/b.md", "docs: second", writer);
    const reply = await w.call("chief_complete", { threadId: fix, skipReview: "small change" });
    expect(reply).toContain("without a review (reason recorded)");
    expect(reply).not.toContain("docs/ check skipped");
    expect(w.docsReads()).toHaveLength(1);
  });

  test("C8: no docs/ commit on the branch: skipReview succeeds with no note", async () => {
    const w = await world();
    const id = await w.worker("Fix checkout totals");
    const reply = await w.call("chief_complete", { threadId: id, skipReview: "small change" });
    expect(reply).toContain("without a review (reason recorded)");
    expect(reply).not.toContain("docs/ check skipped");
    expect(w.docsReads()).toHaveLength(1);
  });

  describe("C8: when the check cannot run, skipReview still completes and the tool reply says why", () => {
    const SKIPPED = /docs\/ check skipped: (.+); skipReview proceeded without it\./;
    test("the project has no checkout path on the plugin server", async () => {
      const w = await world({ path: false });
      const id = await w.worker("Fix checkout totals");
      const reply = await w.call("chief_complete", { threadId: id, skipReview: "small change" });
      expect(reply).toMatch(SKIPPED);
      expect(reply).toContain("docs/ check skipped: no local checkout of the project on the plugin server");
      expect(w.rowState(id)).toBe("complete");
    });
    test("the project checkout is on a remote host: an offending commit is not read", async () => {
      const w = await world({ primaryHostId: "host_elsewhere" });
      const id = await w.worker("Fix checkout totals");
      await w.commit("docs/specs/totals.md", "docs: totals by a worker");
      const reply = await w.call("chief_complete", { threadId: id, skipReview: "small change" });
      expect(reply).toContain("docs/ check skipped: the project checkout is on a remote host, not the plugin server");
      expect(w.rowState(id)).toBe("complete");
      expect(w.docsReads()).toEqual([]);
    });
    test("the pull request head cannot be read from the forge", async () => {
      const w = await world({ ghHead: () => new Error("gh: HTTP 502") });
      const id = await w.worker("Fix checkout totals", { prUrl: PR });
      await w.commit("docs/specs/totals.md", "docs: totals by a worker");
      const reply = await w.call("chief_complete", { threadId: id, skipReview: "small change" });
      expect(reply).toContain("docs/ check skipped: cannot read the pull request head from the forge");
      expect(w.rowState(id)).toBe("complete");
      expect(w.docsReads()).toEqual([]);
    });
    test("the task has no branch", async () => {
      const w = await world();
      const row = await delegate(w.state, w.chief.threadId, "No branch");
      await readyIdle(w.state, row.threadId, "Done");
      const reply = await w.call("chief_complete", { threadId: row.threadId, skipReview: "small change" });
      expect(reply).toContain("docs/ check skipped: no task branch");
    });
    test("the branch cannot be fetched from origin", async () => {
      const w = await world();
      const row = await delegate(w.state, w.chief.threadId, "Unpushed", { branch: "never-pushed" });
      await readyIdle(w.state, row.threadId, "Done");
      const reply = await w.call("chief_complete", { threadId: row.threadId, skipReview: "small change" });
      expect(reply).toContain("docs/ check skipped: could not fetch origin/never-pushed");
    });
  });

  test("a pull request task is read at the PR head sha against the PR base, not at origin/<branch>", async () => {
    let head = "";
    const w = await world({ ghHead: () => JSON.stringify({ headRefName: "task", headRefOid: head, baseRefName: "main" }) });
    const id = await w.worker("Fix checkout totals", { prUrl: PR });
    // The PR head predates the offending commit that was pushed afterwards.
    head = await w.headSha();
    await w.commit("docs/specs/late.md", "docs: pushed after the PR head");
    const reply = await w.call("chief_complete", { threadId: id, skipReview: "small change" });
    expect(reply).not.toContain("docs/ check skipped");
    expect(w.rowState(id)).toBe("complete");
  });

  /** The completion snapshot row of `id`, with its saved diff. */
  const snapshot = async (w: World, id: string) => {
    const row = w.state.db.prepare("SELECT base, head_sha, diff_state, diff_note, diff_path FROM chief_completions WHERE thread_id=?").get(id) as { base: string | null; head_sha: string | null; diff_state: string; diff_note: string | null; diff_path: string | null };
    return { ...row, diff: row.diff_path ? await readFile(row.diff_path, "utf8") : null };
  };
  /** Runs `before` ahead of each real git (and gh) call: it may reject the call, or change the checkout first. */
  const intercept = (before: (file: string, args: string[], cwd: string) => Promise<Error | void> | Error | void) => {
    const real = execFileMock.getMockImplementation()!;
    execFileMock.mockImplementation(async (file: string, args: string[], options: { cwd: string }) => {
      const error = await before(file, args, options.cwd);
      return error ? Promise.reject(error) : real(file, args, options);
    });
  };

  test.each([["skipReview", false], ["a passed gate", true]])("a pull request completion with %s reads the PR head once and fetches once, shared by the docs/ check and the snapshot", async (_label, gated) => {
    let head = "";
    const ghCalls: string[][] = [];
    const w = await world({ ghHead: (call) => { ghCalls.push(call); return JSON.stringify({ headRefName: "task", headRefOid: head, baseRefName: "main" }); } });
    const id = await w.worker("Fix checkout totals", { prUrl: PR });
    head = await w.headSha();
    if (gated) await passGate(w.state, w.chief.threadId, id);
    w.gitCalls.length = 0;
    ghCalls.length = 0;
    const reply = await w.call("chief_complete", gated ? { threadId: id } : { threadId: id, skipReview: "small change" });
    expect(reply).not.toContain("docs/ check skipped");
    expect(w.rowState(id)).toBe("complete");
    expect(w.docsReads()).toHaveLength(gated ? 0 : 1);
    const snap = await snapshot(w, id);
    expect(snap).toMatchObject({ base: "origin/main", head_sha: head, diff_state: "ok" });
    expect(snap.diff).toContain("+++ b/src/code.ts");
    expect(w.gitCalls.filter((args) => args[0] === "fetch")).toEqual([["fetch", "--no-tags", "origin", "main", "task"]]);
    expect(ghCalls.filter((args) => args[0] === "pr" && args[1] === "view")).toHaveLength(1);
  });

  test("a failed docs/ fetch is not shared: the snapshot fetches again and saves the diff", async () => {
    let head = "";
    const w = await world({ ghHead: () => JSON.stringify({ headRefName: "task", headRefOid: head, baseRefName: "main" }) });
    const id = await w.worker("Fix checkout totals", { prUrl: PR });
    head = await w.headSha();
    let failures = 2; // both attempts of the docs/ check's fetch
    intercept((file, args) => (file === "git" && args[0] === "fetch" && failures-- > 0 ? new Error("fetch timed out") : undefined));
    const reply = await w.call("chief_complete", { threadId: id, skipReview: "small change" });
    expect(reply).toContain("docs/ check skipped: could not fetch origin/main and origin/task");
    expect(w.rowState(id)).toBe("complete");
    expect(await snapshot(w, id)).toMatchObject({ base: "origin/main", head_sha: head, diff_state: "ok" });
  });

  test("a failed PR head read is not shared: the snapshot reads it again and saves the diff", async () => {
    let head = "";
    let calls = 0;
    const w = await world({ ghHead: () => (calls += 1) === 1 ? new Error("HTTP 502") : JSON.stringify({ headRefName: "task", headRefOid: head, baseRefName: "main" }) });
    const id = await w.worker("Fix checkout totals", { prUrl: PR });
    head = await w.headSha();
    calls = 0;
    const reply = await w.call("chief_complete", { threadId: id, skipReview: "small change" });
    expect(reply).toContain("docs/ check skipped: cannot read the pull request head from the forge");
    expect(w.rowState(id)).toBe("complete");
    expect(calls).toBe(2);
    expect(await snapshot(w, id)).toMatchObject({ base: "origin/main", head_sha: head, diff_state: "ok" });
  });

  describe("origin/HEAD unset before completion, created by the branch fetch (git 2.49 followRemoteHEAD over protocol v0)", () => {
    /** origin/main is present, origin/HEAD is not; like git 2.49, any fetch from origin creates origin/HEAD. */
    async function noOriginHead(w: World) {
      await git(w.workDir, "remote", "set-head", "origin", "-d");
      intercept(async (file, args, cwd) => {
        if (file === "git" && args[0] === "fetch" && cwd === w.workDir) await git(cwd, "remote", "set-head", "origin", "main");
      });
    }
    test("a docs/ commit no Spec Writer owns is refused", async () => {
      const w = await world();
      const id = await w.worker("Fix checkout totals");
      const offending = await w.commit("docs/specs/totals.md", "docs: totals by a worker");
      await noOriginHead(w);
      expect(await refusal(w.call("chief_complete", { threadId: id, skipReview: "small change" }))).toContain(offending.slice(0, 9));
      expect(w.rowState(id)).not.toBe("complete");
    });
    test("a clean worker completes with its diff against origin/main", async () => {
      const w = await world();
      const id = await w.worker("Fix checkout totals");
      await noOriginHead(w);
      const reply = await w.call("chief_complete", { threadId: id, skipReview: "small change" });
      expect(reply).not.toContain("docs/ check skipped");
      expect(w.rowState(id)).toBe("complete");
      const snap = await snapshot(w, id);
      expect(snap).toMatchObject({ base: "origin/main", head_sha: await w.headSha(), diff_state: "ok" });
      expect(snap.diff).toContain("+++ b/src/code.ts");
    });
  });

  describe("a chat fix run runs the same docs/ check on its ready report", () => {
    /** A worker completed through a passed gate, then the ready chat fix run that replaces it, on an open pull request whose head `forge` controls. */
    async function chatFix() {
      const forge = { head: "", unreadable: false };
      const w = await world({ ghHead: (args) => args.includes("state,headRefOid") ? JSON.stringify({ state: "OPEN", headRefOid: forge.head })
        : forge.unreadable ? new Error("gh: HTTP 502") : JSON.stringify({ headRefName: "task", headRefOid: forge.head, baseRefName: "main" }) });
      const first = await w.worker("Fix checkout totals", { prUrl: PR });
      forge.head = await w.headSha();
      await passGate(w.state, w.chief.threadId, first);
      await w.call("chief_complete", { threadId: first });
      const id = await w.worker("Change the label", { replaces: first, kind: "worker", prUrl: PR });
      const offending = await w.commit("docs/specs/totals.md", "docs: totals by a worker");
      forge.head = await w.headSha();
      return { w, id, offending, forge };
    }
    test("an unowned docs/ commit refuses it with the skipReview text", async () => {
      const { w, id, offending } = await chatFix();
      const message = await refusal(w.call("chief_complete", { threadId: id }));
      expect(message).toContain(`Refusing to complete ${id}: the branch has docs/ commits no Spec Writer of this task is recorded on: ${offending.slice(0, 9)}`);
      expect(w.rowState(id)).not.toBe("complete");
    });
    test("an unreadable docs history completes it with no refusal", async () => {
      const { w, id, forge } = await chatFix();
      forge.unreadable = true;
      await w.call("chief_complete", { threadId: id });
      expect(w.rowState(id)).toBe("complete");
    });
  });

  describe("C9: a passed gate, override and CLI override run no docs check", () => {
    test("override", async () => {
      const w = await world();
      const id = await w.worker("Fix checkout totals");
      await w.commit("docs/specs/totals.md", "docs: totals by a worker");
      w.gitCalls.length = 0;
      const reply = await w.call("chief_complete", { threadId: id, override: "the user accepted it" });
      expect(reply).toContain("without a matching approve");
      expect(reply).not.toContain("docs/ check skipped");
      expect(w.rowState(id)).toBe("complete");
      expect(w.docsReads()).toEqual([]);
    });
    test("CLI override", async () => {
      const w = await world();
      const id = await w.worker("Fix checkout totals");
      await w.commit("docs/specs/totals.md", "docs: totals by a worker");
      w.gitCalls.length = 0;
      const result = await w.state.harness.behavior.runCli(["complete", id, "--override", "the user accepted it"], { threadId: w.chief.threadId, projectId: "proj_1" });
      expect(result.exitCode, result.stderr).toBe(0);
      expect(result.stdout).toContain("without a matching approve");
      expect(w.rowState(id)).toBe("complete");
      expect(w.docsReads()).toEqual([]);
    });
  });

  // Stacked-branch worktrees: a stacked or branch-based plan wave is docs-checked against its plan base (origin/<base>), never origin/HEAD. Source: docs/specs/plan-chains.md.
  describe("a stacked or branch-based plan wave is checked against its plan base", () => {
    const contracts = (n: number) => `# Wave ${n}\nDo the work.\n\n## Contracts to verify\n- Wave ${n} keeps its invariant\n\n## What we're NOT doing\n- x`;
    /** Wave 2 stacks on wave 1 (branch feature-a, one docs/ commit of its own); the pushed `task` branch sits on top of it. The parent's docs/ commit has no trailer. */
    async function stacked(w: World, opts: { plannerBranch?: string; stackOn?: number } = {}) {
      const peer = join(w.workDir, "..", "peer");
      await git(peer, "checkout", "-q", "-B", "feature-a", "main");
      await mkdir(dirname(join(peer, "docs/specs/parent.md")), { recursive: true });
      await writeFile(join(peer, "docs/specs/parent.md"), "parent wave docs\n");
      await git(peer, "add", "-A");
      await git(peer, "commit", "-q", "-m", "docs: parent wave");
      await git(peer, "push", "-q", "origin", "feature-a");
      await git(peer, "checkout", "-q", "task");
      await git(peer, "rebase", "-q", "feature-a");
      await git(peer, "push", "-q", "-f", "origin", "HEAD:task");
      await w.call("chief_plan", { title: "Rework checkout", mission: "Propose how to fix totals", ...(opts.plannerBranch ? { branch: opts.plannerBranch } : {}) });
      const planner = (await status(w.state)).threads.filter((row) => row.role === "planner" && row.chiefThreadId === w.chief.threadId).at(-1)!;
      const waves = [{ body: contracts(1), dependsOn: [] }, { body: wave(2), dependsOn: [], ...(opts.stackOn ? { stackOn: opts.stackOn } : {}) }];
      await report(w.state, planner.threadId, { state: "ready", result: "Plan summary.", plan: waves });
      await approvePlan(w.state, w.chief.threadId, planner.threadId);
      return planner;
    }
    const launch = async (w: World, planThreadId: string, waveNo: number, extra: object) => {
      await delegateWave(w.state, w.chief.threadId, planThreadId, waveNo, extra);
      const id = workerOn(w.state, planThreadId, waveNo).thread_id as string;
      await readyIdle(w.state, id, READY);
      return id;
    };
    const complete = (w: World, threadId: string) => w.call("chief_complete", { threadId, skipReview: "small change" });

    test("stackOn: the parent wave's docs/ commit is outside the range, so the wave completes with no note; a docs/ commit of its own is still refused", async () => {
      const w = await world();
      const planner = await stacked(w, { stackOn: 1 });
      await launch(w, planner.threadId, 1, { branch: "feature-a" });
      const id = await launch(w, planner.threadId, 2, { branch: "task" });
      w.gitCalls.length = 0;
      const own = await w.commit("docs/specs/own.md", "docs: by the wave worker");
      const message = await refusal(complete(w, id));
      expect(message).toContain(own.slice(0, 9));
      expect(message).not.toContain("docs: parent wave");
      expect(w.gitCalls).toContainEqual(["fetch", "--no-tags", "origin", "feature-a", "task"]);
      expect(w.rowState(id)).not.toBe("complete");
    });

    test("stackOn with only the parent's docs/ commit: completes with no note and fetches origin/<plan base>", async () => {
      const w = await world();
      const planner = await stacked(w, { stackOn: 1 });
      await launch(w, planner.threadId, 1, { branch: "feature-a" });
      const id = await launch(w, planner.threadId, 2, { branch: "task" });
      w.gitCalls.length = 0;
      const reply = await complete(w, id);
      expect(reply).toContain("without a review (reason recorded)");
      expect(reply).not.toContain("docs/ check skipped");
      expect(w.rowState(id)).toBe("complete");
      expect(w.docsReads()).toHaveLength(1);
      expect(w.gitCalls).toContainEqual(["fetch", "--no-tags", "origin", "feature-a", "task"]);
    });

    test("the same wave with no plan base is read against origin/HEAD: the parent's docs/ commit is then refused", async () => {
      const w = await world();
      const planner = await stacked(w);
      const id = await launch(w, planner.threadId, 2, { branch: "task" });
      const message = await refusal(complete(w, id));
      expect(message).toContain("docs: parent wave");
      expect(w.gitCalls).not.toContainEqual(["fetch", "--no-tags", "origin", "feature-a", "task"]);
    });

    test("a plan started on a branch checks its waves against that branch", async () => {
      const w = await world();
      const planner = await stacked(w, { plannerBranch: "feature-a" });
      const id = await launch(w, planner.threadId, 2, { branch: "task" });
      const reply = await complete(w, id);
      expect(reply).not.toContain("docs/ check skipped");
      expect(w.rowState(id)).toBe("complete");
      expect(w.gitCalls).toContainEqual(["fetch", "--no-tags", "origin", "feature-a", "task"]);
    });

    test("an unresolved plan base skips the check with its reason, and the skip still completes", async () => {
      const w = await world();
      const planner = await stacked(w, { stackOn: 1 });
      await launch(w, planner.threadId, 1, { branch: "feature-a" });
      const id = await launch(w, planner.threadId, 2, { branch: "task" });
      w.state.db.prepare("UPDATE managed_threads SET branch=NULL WHERE plan_thread_id=? AND plan_wave=1").run(planner.threadId);
      await readyIdle(w.state, id, READY); // the thread store reloads its row cache on its next write
      w.gitCalls.length = 0;
      const reply = await complete(w, id);
      expect(reply).toContain("docs/ check skipped: stack base unresolved: wave 1's chain has no task branch yet; skipReview proceeded without it.");
      expect(w.rowState(id)).toBe("complete");
      expect(w.docsReads()).toEqual([]);
    });

    test("with a pull request the check is unchanged: the PR's own base, not the plan base", async () => {
      let head = "";
      const w = await world({ ghHead: () => JSON.stringify({ headRefName: "task", headRefOid: head, baseRefName: "main" }) });
      const planner = await stacked(w, { stackOn: 1 });
      await launch(w, planner.threadId, 1, { branch: "feature-a" });
      const id = await launch(w, planner.threadId, 2, { branch: "task", prUrl: PR });
      head = await w.headSha();
      const message = await refusal(complete(w, id));
      expect(message).toContain("docs: parent wave");
      expect(w.gitCalls).not.toContainEqual(["fetch", "--no-tags", "origin", "feature-a", "task"]);
    });
  });
});
