import { afterEach, describe, expect, test, vi } from "vitest";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { MIGRATIONS } from "../src/db/migrations";
import { plan, planWave } from "./flowHelpers";
import { configurationContext, delegate, disposals, elapse, disposeAll, execFileMock, setup, start, status } from "./harness";
import { executionFlags, hasSpawn } from "./spawnLine";
import * as sdkTesting from "@get-bb/plugin-sdk/testing";
import { provideSdk } from "./sdk";

provideSdk(sdkTesting);
vi.mock("node:child_process", async () => (await import("./execMock")).childProcessMock());
afterEach(disposeAll);
describe("chief_research", () => {
  type State = Awaited<ReturnType<typeof setup>>;
  const PICK = { providerId: "codex", model: "gpt-6-astra", reasoningLevel: "high" };
  const ask = (extra: Record<string, unknown> = {}) => ({ question: "Who calls this?", ...extra });
  const researcherSpawn = (state: State) => state.spawned.findLast((args) => args.pluginMetadata?.role === "researcher");
  const researcherRows = (state: State) => state.db.prepare("SELECT thread_id, chief_thread_id, role, brief, branch FROM managed_threads WHERE role='researcher'").all() as { thread_id: string; chief_thread_id: string; role: string; brief: string; branch: string | null }[];
  const callRows = (state: State) => state.db.prepare("SELECT caller_thread_id, role, mode, run_id, outcome FROM chief_research_calls ORDER BY id").all() as { caller_thread_id: string; role: string | null; mode: string | null; run_id: string | null; outcome: string }[];
  /** The helper spawn command, found by the vocabulary's fixed spawn start, never by the prose around it. */
  const helperLine = (spawn: { prompt: unknown }) => (spawn.prompt as string).split("\n").find(hasSpawn)!;
  const setResearcherPick = (state: State, selection: object | null = PICK) => state.harness.behavior.callRpc("setRoleModel", { hostId: "host_1", role: "researcher", selection } as never);

  /** A Chief (or a thread of another role under it) in the first project. Chief's own model is codex/gpt-6-astra, to prove the researcher never inherits it. */
  async function roleThread(state: State, role: string) {
    const chief = await start(state);
    const opts = { threadId: chief.threadId, projectId: "proj_1" };
    state.live.set(chief.threadId, { ...state.live.get(chief.threadId)!, providerId: "codex" });
    state.setThreadExecution({ model: "gpt-6-astra" });
    if (role === "chief") return chief.threadId;
    if (role === "worker") return (await delegate(state, chief.threadId)).threadId;
    if (role === "planner") await state.harness.behavior.runCli(["plan", "--title", "Rework", "--mission", "Propose"], opts);
    if (role === "reviewer") await state.harness.behavior.callAgentTool("chief_review", { branch: "feature/x" }, opts);
    if (role === "advisor") {
      const planner = await plan(state, chief.threadId, [planWave(1), planWave(2)]);
      await state.harness.behavior.callAgentTool("chief_consult", { planThreadId: planner.threadId, title: "Rework", mission: "Explore" }, opts);
    }
    if (role === "researcher") await state.harness.behavior.callAgentTool("chief_research", ask(), opts);
    return (await status(state)).threads.find((row) => row.role === role)!.threadId;
  }
  const call = (state: State, threadId: string, params: unknown) =>
    state.harness.behavior.callAgentTool("chief_research", params, { threadId, projectId: "proj_1" });

  test("an active Chief's call starts one researcher row with the brief, reports where it answers, and records one call row", async () => {
    const state = await setup();
    const chief = await roleThread(state, "chief");
    const reply = await call(state, chief, ask()) as string;
    const [row, ...more] = researcherRows(state);
    expect(more).toEqual([]);
    expect(reply).toContain(row!.thread_id);
    expect(reply).toContain("Who calls this?");
    expect(row).toMatchObject({ role: "researcher", chief_thread_id: chief, branch: null });
    const spawn = researcherSpawn(state);
    expect(spawn.prompt).toContain("Who calls this?");
    expect(spawn.prompt).toContain(chief);
    expect(row.brief).toBe(spawn.prompt);
    expect(spawn.environment).toEqual({ type: "host", hostId: "host_1", workspace: { type: "managed-worktree", baseBranch: { kind: "default" } } });
    expect(callRows(state)).toEqual([{ caller_thread_id: chief, role: "chief", mode: null, run_id: null, outcome: "spawned" }]);
  });

  // Contract (plan wave 3): the title is `Research · ` plus the question clipped to 60 characters; the brief has stages 1-2 and the Answer outcome, no design stage.
  // Regression: a leftover design stage, waiting route or user-question path in the Researcher's brief.
  test("the title is Research and the brief has stages 1-2 and the Answer outcome only", async () => {
    const state = await setup();
    const chief = await roleThread(state, "chief");
    await call(state, chief, ask({ question: "Q".repeat(100) }));
    const spawn = researcherSpawn(state);
    expect((spawn.title as string).startsWith("Research · QQQ")).toBe(true);
    expect((spawn.title as string).slice("Research · ".length).length).toBeLessThanOrEqual(60);
    const prompt = spawn.prompt as string;
    expect(prompt.match(/^- Stage [12], /gm)).toHaveLength(2);
    expect(prompt.match(/^- Answer: /gm)).toHaveLength(1);
    for (const gone of [/^- Stage 3/m, /design\.md/, /ste-lint|asd-ste100/, /AskUserQuestion/, /waitingOnUser/]) expect(prompt).not.toMatch(gone);
  });

  // Contract: the mode is passed only to a provider that explicitly declares it. Regression: acp-agy-style providers failed the spawn on Chief's mode.
  test("an unpinned researcher on a project default that declares Chief's permission mode gets the spawn mode and the helper flag", async () => {
    const state = await setup();
    state.setProjectDefaults({ providerId: "claude-code", model: "claude-opus-5" });
    await call(state, await roleThread(state, "chief"), ask());
    const spawn = researcherSpawn(state);
    expect(spawn).toMatchObject({ permissionMode: "auto" });
    expect(spawn.prompt).toContain("--permission-mode auto");
  });

  test.each([
    ["a pinned provider that does not declare it", async (state: State) => { await setResearcherPick(state, { providerId: "acp-antigravity", model: "gemini-3-pro", reasoningLevel: "high" }); }],
    ["an unpinned project default that does not declare it", async (state: State) => { state.setProjectDefaults({ providerId: "acp-antigravity", model: "gemini-3-pro" }); }],
    ["no provider resolvable", async (_state: State) => {}],
  ])("%s: neither the spawn mode nor the helper flag", async (_name, arrange) => {
    const state = await setup();
    await arrange(state);
    await call(state, await roleThread(state, "chief"), ask());
    const spawn = researcherSpawn(state);
    expect(spawn).not.toHaveProperty("permissionMode");
    expect(spawn.prompt).not.toContain("--permission-mode");
  });

  test("a failed provider discovery omits the mode even for a provider that would declare it", async () => {
    const state = await setup({ providerListFails: true });
    await setResearcherPick(state, { providerId: "claude-code", model: "claude-opus-5", reasoningLevel: "high" });
    await call(state, await roleThread(state, "chief"), ask());
    const spawn = researcherSpawn(state);
    expect(spawn).not.toHaveProperty("permissionMode");
    expect(spawn.prompt).not.toContain("--permission-mode");
  });

  describe("model", () => {
    test("a usable researcher pick runs the thread on it and the helper command carries the same flags", async () => {
      const state = await setup();
      await setResearcherPick(state);
      await call(state, await roleThread(state, "chief"), ask());
      const spawn = researcherSpawn(state);
      expect(spawn).toMatchObject(PICK);
      expect(helperLine(spawn)).toContain(executionFlags({ providerId: "codex", model: "gpt-6-astra", reasoningLevel: "high" }));
      });

    // Contract: with no Research helper pick the helpers reuse the execution already resolved for the researcher, with no second catalog lookup.
    // Regression: a second lookup that fails or times out launches the researcher pinned while the helper command silently drops to BB's default.
    test("no helper pick: one catalog lookup for the run, and the helper command carries the researcher's resolved flags", async () => {
      const state = await setup();
      await setResearcherPick(state);
      await call(state, await roleThread(state, "chief"), ask());
      expect(state.catalogReads.filter((id) => id === "codex")).toHaveLength(1);
      expect(helperLine(researcherSpawn(state))).toContain(executionFlags({ providerId: "codex", model: "gpt-6-astra", reasoningLevel: "high" }));
    });

    test.each([
      ["no pick", async (_state: State) => {}],
      ["a pick whose model left the catalog", async (state: State) => { await setResearcherPick(state, { ...PICK, model: "gone" }); }],
      // Only the removed per-mode picks exist: nothing reads them at runtime.
      ["only an investigate pick in the retired per-mode table", async (state: State) => {
        state.db.prepare("INSERT INTO research_mode_models (host_id, mode, provider_id, model, reasoning_level, updated_at) VALUES ('host_1', 'investigate', 'codex', 'gpt-6-astra', 'high', 1)").run();
      }],
    ])("%s: BB's default (empty execution), no model flags in the helper command, and Chief's own model is not inherited", async (_name, arrange) => {
      const state = await setup();
      await arrange(state);
      await call(state, await roleThread(state, "chief"), ask());
      const spawn = researcherSpawn(state);
      expect(spawn).not.toHaveProperty("providerId");
      expect(spawn).not.toHaveProperty("model");
      const spawnLine = helperLine(spawn);
      // The first flag the vocabulary renders for any pinned model is absent.
      expect(spawnLine).not.toContain(executionFlags({ providerId: "p", model: "m" }).split(" ")[0]);
      });

    // Contract: a Research helper pick moves only the helper spawn command; the researcher keeps its own pick, and a cooling helper model refuses before any spawn.
    // Regression: helpers still inheriting the researcher's model, or the helper pick leaking onto the researcher thread.
    describe("research helper pick", () => {
      const HELPER = { providerId: "codex", model: "gpt-6-mini", reasoningLevel: "medium" };
      const setHelperPick = (state: State) => state.harness.behavior.callRpc("setRoleModel", { hostId: "host_1", role: "research-helper", selection: HELPER } as never);

      test.each([["a researcher pick", true], ["no researcher pick", false]])("%s: the helper command names the helper pick and the researcher thread does not", async (_name, researcherPick) => {
        const state = await setup();
        if (researcherPick) await setResearcherPick(state);
        await setHelperPick(state);
        await call(state, await roleThread(state, "chief"), ask());
        expect(helperLine(researcherSpawn(state))).toContain(executionFlags({ providerId: "codex", model: "gpt-6-mini", reasoningLevel: "medium" }));
        if (researcherPick) expect(researcherSpawn(state)).toMatchObject(PICK);
        else expect(researcherSpawn(state)).not.toHaveProperty("providerId");
      });

      // Regression: a second Chief-mode read for the helper's provider dropped the helper flag when only that read failed.
      test("a helper on another provider is checked against the same single read of Chief's mode", async () => {
        const state = await setup();
        await setResearcherPick(state, { providerId: "claude-code", model: "claude-opus-5", reasoningLevel: "high" });
        await setHelperPick(state);
        const chief = await roleThread(state, "chief");
        let reads = 0;
        state.harness.sdk.stub("threads.defaultExecutionOptions", async () => ++reads === 1 ? { permissionMode: "full" } : Promise.reject(new Error("lookup failed")));
        await call(state, chief, ask());
        expect(reads).toBe(1);
        expect(researcherSpawn(state)).toMatchObject({ providerId: "claude-code", permissionMode: "full" });
        expect(helperLine(researcherSpawn(state))).toContain("--permission-mode full");
      });

      test("a cooling helper model refuses before any spawn", async () => {
        const state = await setup();
        await setResearcherPick(state);
        await setHelperPick(state);
        const chief = await roleThread(state, "chief");
        state.db.prepare("INSERT INTO provider_cooldowns (provider_id, model, until_at, reason, updated_at) VALUES ('codex', 'gpt-6-mini', ?, 'x', 0)").run(Date.now() + 600_000);
        await expect(call(state, chief, ask())).rejects.toThrow(/cooling down until \d{4}-/);
        expect(researcherSpawn(state)).toBeUndefined();
      });
    });

    test("a cooling researcher pick refuses before any spawn and leaves one error row", async () => {
      const state = await setup();
      await setResearcherPick(state);
      const chief = await roleThread(state, "chief");
      state.db.prepare("INSERT INTO provider_cooldowns (provider_id, model, until_at, reason, updated_at) VALUES ('codex', 'gpt-6-astra', ?, 'x', 0)").run(Date.now() + 600_000);
      await expect(call(state, chief, ask())).rejects.toThrow(/cooling down until \d{4}-/);
      expect(researcherSpawn(state)).toBeUndefined();
      expect(callRows(state)).toEqual([{ caller_thread_id: chief, role: "chief", mode: null, run_id: null, outcome: "error" }]);
    });

    test("a cooling model Chief itself runs on does not block a researcher on a different pick", async () => {
      const state = await setup();
      await setResearcherPick(state, { providerId: "claude-code", model: "claude-opus-5", reasoningLevel: "high" });
      const chief = await roleThread(state, "chief");
      state.db.prepare("INSERT INTO provider_cooldowns (provider_id, model, until_at, reason, updated_at) VALUES ('codex', 'gpt-6-astra', ?, 'x', 0)").run(Date.now() + 600_000);
      await expect(call(state, chief, ask())).resolves.toContain("Started Researcher thread");
    });
  });

  describe("provider pre-flight", () => {
    test("refuses a provider that is not installed before any spawn, warns but starts when signed out or out of quota, and fails open otherwise", async () => {
      let usage: (args: any) => unknown = () => ({});
      const state = await setup({ usageLimits: (args) => usage(args) });
      await setResearcherPick(state);
      const chief = await roleThread(state, "chief");
      usage = () => ({ codex: { status: "not_installed" } });
      await expect(call(state, chief, ask())).rejects.toThrow(/not_installed/);
      expect(researcherSpawn(state)).toBeUndefined();
      usage = () => ({ codex: { status: "ok", windows: [{ label: "5h", usedPercent: 100, resetsAt: "2026-10-08T12:00:00Z" }] } });
      await call(state, chief, ask());
      expect(state.harness.logEntries.some((entry) => entry.level === "warn" && entry.message.includes("5h") && entry.message.includes("2026-10-08T12:00:00Z"))).toBe(true);
      for (const status of ["unauthenticated", "expired"]) {
        usage = () => ({ codex: { status } });
        await call(state, chief, ask());
        expect(state.harness.logEntries.some((entry) => entry.level === "warn" && entry.message.includes(`codex reports ${status}`))).toBe(true);
      }
      usage = () => ({ codex: { status: "error", message: "x" } });
      await call(state, chief, ask());
      usage = () => { throw new Error("rpc down"); };
      await call(state, chief, ask());
      expect(state.spawned.filter((args) => args.pluginMetadata?.role === "researcher")).toHaveLength(5);
      expect(callRows(state).map((row) => row.outcome)).toEqual(["error", "spawned", "spawned", "spawned", "spawned", "spawned"]);
    });

    test("a full window with a null resetsAt still starts and warns without a reset time", async () => {
      const state = await setup({ usageLimits: () => ({ codex: { status: "ok", windows: [{ label: "5h", usedPercent: 100, resetsAt: null }] } }) });
      await setResearcherPick(state);
      await call(state, await roleThread(state, "chief"), ask());
      expect(researcherSpawn(state)).toBeDefined();
      const warning = state.harness.logEntries.find((entry) => entry.level === "warn" && entry.message.includes("5h") && entry.message.includes("100%"));
      expect(warning).toBeDefined();
      expect(warning?.message).not.toContain("null");
    });

    test.each([
      ["throws synchronously", { usageLimits: () => { throw new Error("rpc down"); } }],
      ["is absent on an older host", {}],
    ])("fails open when system.usageLimits %s", async (_case, system) => {
      const state = await setup({ system });
      await setResearcherPick(state);
      await call(state, await roleThread(state, "chief"), ask());
      expect(researcherSpawn(state)).toBeDefined();
    });

    test("an unpinned researcher (BB default) makes no usage check", async () => {
      const usageLimits = vi.fn(async () => ({}));
      const state = await setup({ usageLimits });
      await call(state, await roleThread(state, "chief"), ask());
      expect(usageLimits).not.toHaveBeenCalled();
    });
  });

  describe("environment", () => {
    const BRANCH = "feature/pr-head";
    const SHA = "0123456789abcdef0123456789abcdef01234567";

    function stubOriginGit(gitCalls: string[][], sha: string | null = SHA) {
      execFileMock.mockImplementation(async (file: string, args: string[]) => {
        if (file !== "git") throw new Error(`unexpected CLI ${file}`);
        gitCalls.push(args);
        if (args[0] === "symbolic-ref") throw Object.assign(new Error("not symbolic"), { code: 1 });
        if (args[0] === "rev-parse" && args[1] === "--verify") {
          if (sha === null || !args[3]?.startsWith("refs/remotes/origin/")) throw Object.assign(new Error("missing ref"), { code: 1 });
          return { stdout: `${sha}\n`, stderr: "" };
        }
        return { stdout: "", stderr: "" };
      });
    }

    async function envSetup(opts: { projectPath?: string; defaultBranch?: string; sha?: string | null } = { projectPath: "/repo/proj", defaultBranch: "main" }) {
      const state = await setup(opts.projectPath ? { projectPath: opts.projectPath } : {});
      if (opts.defaultBranch) {
        state.harness.sdk.stub("environments.get", async ({ environmentId }: { environmentId: string }) => ({
          id: environmentId, hostId: "host_1", path: `/repo/builder/${environmentId}`, defaultBranch: opts.defaultBranch,
          workspaceProvisionType: environmentId.startsWith("env_worker") ? "managed-worktree" : null,
        }));
      }
      const gitCalls: string[][] = [];
      stubOriginGit(gitCalls, opts.sha);
      const chief = await roleThread(state, "chief");
      return { state, chief, gitCalls };
    }

    test("without a branch it cuts a fresh managed worktree from chief-research/<default>, records the default branch and reports origin/<default> at <sha12>", async () => {
      const { state, chief, gitCalls } = await envSetup();
      const reply = await call(state, chief, ask()) as string;
      expect(reply.split("\n")).toHaveLength(1);
      expect(reply).toContain(`origin/main at ${SHA.slice(0, 12)}`);
      const spawn = researcherSpawn(state);
      expect(spawn.environment).toEqual({ type: "host", hostId: "host_1", workspace: { type: "managed-worktree", baseBranch: { kind: "named", name: "chief-research/main" } } });
      expect(researcherRows(state)[0]!.branch).toBe("main");
      expect(gitCalls.some((args) => args[0] === "update-ref" && args[2] === "refs/heads/main")).toBe(false);
      expect(gitCalls.some((args) => args[0] === "update-ref" && args[2] === "refs/heads/chief-research/main")).toBe(true);
    });

    test("with a branch it cuts a fresh managed worktree from chief-research/<branch>, records the branch, reports origin/<branch> at <sha12> and puts the branch in no prompt", async () => {
      const { state, chief } = await envSetup();
      const reply = await call(state, chief, ask({ branch: BRANCH })) as string;
      expect(reply.split("\n")).toHaveLength(1);
      expect(reply).toContain(`origin/${BRANCH} at ${SHA.slice(0, 12)}`);
      const spawn = researcherSpawn(state);
      expect(spawn.environment).toEqual({ type: "host", hostId: "host_1", workspace: { type: "managed-worktree", baseBranch: { kind: "named", name: `chief-research/${BRANCH}` } } });
      expect(spawn.prompt).not.toContain(BRANCH);
      expect(researcherRows(state)[0]!.branch).toBe(BRANCH);
    });

    test("a Chief with no environment still starts in a default-base managed worktree with one warning and no git", async () => {
      const { state, chief, gitCalls } = await envSetup();
      state.live.set(chief, { ...state.live.get(chief)!, environmentId: undefined } as any);
      const reply = await call(state, chief, ask()) as string;
      const lines = reply.split("\n");
      expect(lines).toHaveLength(2);
      expect(lines[1]).toMatch(/Default branch unknown/);
      expect(researcherSpawn(state).environment).toEqual({ type: "host", hostId: "host_1", workspace: { type: "managed-worktree", baseBranch: { kind: "default" } } });
      expect(researcherRows(state)[0]!.branch).toBeNull();
      expect(gitCalls).toEqual([]);
    });

    test("a warning-only researchBase result without a branch falls back to default-base worktree, keeps the default branch on the row and warns", async () => {
      const { state, chief, gitCalls } = await envSetup({ defaultBranch: "main" });
      const reply = await call(state, chief, ask()) as string;
      const lines = reply.split("\n");
      expect(lines).toHaveLength(2);
      expect(lines[1]).toMatch(/no source host recorded/);
      expect(researcherSpawn(state).environment).toEqual({ type: "host", hostId: "host_1", workspace: { type: "managed-worktree", baseBranch: { kind: "default" } } });
      expect(researcherRows(state)[0]!.branch).toBe("main");
      expect(gitCalls).toEqual([]);
    });

    test("a warning-only researchBase result with a branch falls back to the named branch with task branch sync, keeps the branch on the row and warns", async () => {
      const { state, chief, gitCalls } = await envSetup({ defaultBranch: "main" });
      const reply = await call(state, chief, ask({ branch: BRANCH })) as string;
      const lines = reply.split("\n");
      expect(lines).toHaveLength(2);
      expect(lines[0]).toContain(BRANCH);
      expect(lines[1]).toMatch(/no source host recorded/);
      expect(researcherSpawn(state).environment).toEqual({ type: "host", hostId: "host_1", workspace: { type: "managed-worktree", baseBranch: { kind: "named", name: BRANCH } } });
      expect(researcherRows(state)[0]!.branch).toBe(BRANCH);
      expect(state.harness.logEntries.some((entry) => entry.level === "warn" && entry.message.includes(BRANCH))).toBe(true);
      expect(gitCalls).toEqual([]);
    });

    test.each(["feature/*", "--upload-pack=x", "a..b", "feat\nbar"])("rejects invalid explicit branch %j before any git, research prep, or spawn", async (badBranch) => {
      const { state, chief, gitCalls } = await envSetup();
      await expect(call(state, chief, ask({ branch: badBranch }))).rejects.toThrow();
      expect(researcherSpawn(state)).toBeUndefined();
      expect(gitCalls).toEqual([]);
      expect(state.harness.logEntries.some((entry) => entry.level === "warn" && entry.message.includes("Task branch"))).toBe(false);
    });
  });

  describe("who may call", () => {
    test.each(["planner", "worker", "advisor", "reviewer", "researcher"])("a %s is refused, nothing spawns, and the call row names the role", async (role) => {
      const state = await setup();
      const threadId = await roleThread(state, role);
      const spawned = state.spawned.length;
      const rows = callRows(state).length;
      await expect(call(state, threadId, ask())).rejects.toThrow(/available only to an active Chief/);
      await expect(call(state, threadId, ask({ branch: "feature/x" }))).rejects.toThrow(/available only to an active Chief/);
      expect(state.spawned).toHaveLength(spawned);
      expect(callRows(state).slice(rows)).toEqual(Array(2).fill({ caller_thread_id: threadId, role, mode: null, run_id: null, outcome: "error" }));
    });

    test("a planner's refusal points it at helper threads", async () => {
      const state = await setup();
      await expect(call(state, await roleThread(state, "planner"), ask())).rejects.toThrow(/helper threads/);
    });

    test("an unmanaged thread and a superseded Chief are refused", async () => {
      const state = await setup();
      state.addLive("thr_user", "proj_1");
      await expect(call(state, "thr_user", ask())).rejects.toThrow(/only to an active Chief/);
      const old = await roleThread(state, "chief");
      state.live.set(old, { ...state.live.get(old)!, archivedAt: Date.now() });
      await state.harness.behavior.emitThreadEvent("thread.archived", { thread: state.live.get(old)! });
      await expect(call(state, old, ask())).rejects.toThrow(/only to an active Chief/);
      expect(researcherSpawn(state)).toBeUndefined();
      expect(execFileMock).not.toHaveBeenCalled();
      expect(callRows(state)).toEqual([
        { caller_thread_id: "thr_user", role: null, mode: null, run_id: null, outcome: "error" },
        { caller_thread_id: old, role: "chief", mode: null, run_id: null, outcome: "error" },
      ]);
    });

    test.each([{}, { question: "" }, { question: "x".repeat(4_001) }])("a malformed question %j is rejected before any row is written", async (params) => {
      const state = await setup();
      await expect(call(state, await roleThread(state, "chief"), params)).rejects.toThrow();
      expect(researcherSpawn(state)).toBeUndefined();
    });
  });

  describe("rpc contract", () => {
    test("the rpc contract has no setResearchModel or setResearchSettings", async () => {
      const state = await setup();
      await expect(state.harness.behavior.callRpc("setResearchModel" as never, { hostId: "host_1", mode: "survey", selection: PICK } as never)).rejects.toThrow();
      await expect(state.harness.behavior.callRpc("setResearchSettings" as never, { enabled: false } as never)).rejects.toThrow();
    });
  });

  describe("configure", () => {
    test("Chief always gets the chief_research tool", async () => {
      const state = await setup();
      const threadId = await roleThread(state, "chief");
      const configured = () => state.harness.behavior.resolveAgentConfiguration(configurationContext(threadId));
      expect((await configured()).tools.map((tool) => tool.name)).toContain("chief_research");
    });

    test.each(["planner", "researcher", "worker", "advisor", "reviewer"])("a %s never gets chief_research or a research instruction line", async (role) => {
      const state = await setup();
      const config = await state.harness.behavior.resolveAgentConfiguration(configurationContext(await roleThread(state, role)));
      expect(config.tools.map((tool) => tool.name)).not.toContain("chief_research");
      expect(config.instructions).not.toContain("chief_research");
    });
  });

  describe("report and supervision", () => {
    const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
    const alertsTo = (state: State, chief: string) => state.sent.filter((message) => message.threadId === chief).map((message) => message.input[0].text as string);

    // Contract (plan-1 step 5): a ready researcher report reaches Chief as the standard report alert whose Next line says research is advisory
    // and nothing is left to review or complete (the alert shows the action as its own line). Regression: the generic "Inspect live evidence ... review, complete" line (it sends Chief to review a researcher).
    test("a ready researcher report alerts Chief once with the advisory Next line", async () => {
      const state = await setup();
      const chief = await roleThread(state, "chief");
      const researcher = await roleThread(state, "researcher");
      await state.harness.behavior.callAgentTool("chief_report", { state: "ready", result: "Callers: a.ts, b.ts." }, { threadId: researcher, projectId: "proj_1" });
      const alerts = alertsTo(state, chief);
      expect(alerts).toHaveLength(1);
      expect(alerts[0]).toContain("Callers: a.ts, b.ts.");
      expect(alerts[0]).toContain(researcher);
      expect(alerts[0]).not.toContain("chief_review");
      expect(alerts[0]).not.toContain("chief_complete");
    });

    // Contract (plan-1 step 5, supervision): no unread, unreported or grace-period alert is raised for a researcher any more, however long it is idle
    // without reporting. Regression: a revived unreported-researcher timer or alert.
    test("an idle researcher that never reports raises no research-specific alert", async () => {
      const state = await setup();
      const chief = await roleThread(state, "chief");
      const researcher = await roleThread(state, "researcher");
      for (let i = 0; i < 4; i++) {
        elapse(3 * 60 * 60 * 1000);
        await state.supervisorCycle();
      }
      await settle();
      expect(state.db.prepare("SELECT dedupe_key FROM alert_outbox WHERE dedupe_key LIKE ?").all(`${researcher}:%`)).toEqual([]);
    });

    // Contract (plan-1 step 5, sweep): the standard sweep completes a researcher that reported ready once its live status is idle. Regression: a ready
    // researcher row staying open in the roster, or a busy one being completed.
    test("the sweep completes a researcher that reported ready and leaves a busy one open", async () => {
      const state = await setup();
      await roleThread(state, "chief");
      const researcher = await roleThread(state, "researcher");
      const stateOf = () => (state.db.prepare("SELECT state FROM managed_threads WHERE thread_id=?").get(researcher) as { state: string }).state;
      state.live.set(researcher, { ...state.live.get(researcher)!, status: "active" });
      await state.harness.behavior.callAgentTool("chief_report", { state: "ready", result: "Answer." }, { threadId: researcher, projectId: "proj_1" });
      await settle();
      expect(stateOf()).not.toBe("complete");
      state.live.set(researcher, { ...state.live.get(researcher)!, status: "idle" });
      await state.harness.behavior.emitThreadEvent("thread.idle", { thread: state.live.get(researcher)!, lastAssistantText: "done" });
      await settle();
      expect(stateOf()).toBe("complete");
    });
  });

  describe("researcher role model", () => {
    test("setRoleModel round-trips selections.researcher, a null clears it and it stays cleared, and a pick the catalog dropped is listed unusable", async () => {
      const state = await setup();
      const host = async () => ((await state.harness.behavior.callRpc("modelConfiguration", null)) as any).hosts[0];
      expect((await host()).selections.researcher).toBeNull();
      await setResearcherPick(state);
      expect((await host()).selections.researcher).toEqual(PICK);
      expect((await host()).unusable).toEqual([]);
      await setResearcherPick(state, { ...PICK, model: "gone" });
      expect((await host()).unusable).toEqual(["researcher"]);
      await setResearcherPick(state, null);
      expect((await host()).selections.researcher).toBeNull();
      expect((await host()).unusable).toEqual([]);
      state.db.prepare("INSERT INTO research_mode_models (host_id, mode, provider_id, model, reasoning_level, updated_at) VALUES ('host_1', 'investigate', 'codex', 'gpt-6-astra', 'high', 1)").run();
      expect((await host()).selections.researcher).toBeNull();
    });
  });

  test("migration copies the single research pick to every mode and drops research_model", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "chief-upgrade-research" });
    disposals.push(() => harness.lifecycle.dispose());
    const db = bb.storage.database();
    bb.storage.migrate(db, MIGRATIONS.slice(0, MIGRATIONS.findIndex((statement) => statement.includes("research_mode_models"))));
    db.prepare(`INSERT INTO research_model (host_id, provider_id, model, reasoning_level, updated_at) VALUES (?, ?, ?, ?, ?)`)
      .run("host_1", "codex", "gpt-6-astra", "high", 1);

    bb.storage.migrate(db, MIGRATIONS);

    const copied = { host_id: "host_1", provider_id: "codex", model: "gpt-6-astra", reasoning_level: "high" };
    expect(db.prepare(`SELECT host_id, mode, provider_id, model, reasoning_level FROM research_mode_models ORDER BY mode`).all())
      .toEqual(["investigate", "review", "survey"].map((mode) => ({ ...copied, mode })));
    expect(db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='research_model'`).get()).toBeUndefined();
    expect(() => db.prepare(`INSERT INTO research_mode_models (host_id, mode, provider_id, model, reasoning_level, updated_at) VALUES ('h', 'bogus', 'p', 'm', 'high', 1)`).run()).toThrow();
  });

  // The SDK cuts configure() instructions at 32768 chars (the testing host slices the same way), and chief.md may be up to 32,000; the project name is also unbounded input.
  test.each([[5_000, 4], [32_000, 4], [5_000, 5_000]])("a %i-char chief.md and a %i-char project name only trim project rules: Chief's own instructions stay inside the 32768-char cut", async (size, nameLength) => {
    const marker = "# Project rules marker";
    const state = await setup({ rules: `${marker}\n${"- Project rule text.\n".repeat(Math.ceil(size / 21))}`.slice(0, size) });
    const threadId = await roleThread(state, "chief");
    const { instructions } = await state.harness.behavior.resolveAgentConfiguration(configurationContext(threadId, "proj_1", "N".repeat(nameLength)));
    // Only the 32,000-char chief.md reaches the SDK cap, so it still exercises the cut; the 5,000-char cases fit uncut.
    if (size === 32_000) expect(instructions!.length).toBe(32768);
    else expect(instructions!.length).toBeLessThanOrEqual(32768);
    const core = "# Chief core rules (always apply)";
    expect(instructions).toContain(core);
    // The core section ends at the next heading; the project rules come after it.
    const coreEnd = instructions!.indexOf("\n# ", instructions!.indexOf(core) + core.length);
    expect(coreEnd).toBeGreaterThan(-1);
    expect(instructions!.indexOf(marker)).toBeGreaterThan(coreEnd);
  });
});
