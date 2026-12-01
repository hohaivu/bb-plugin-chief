import { afterEach, describe, expect, test, vi } from "vitest";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { MIGRATIONS } from "../src/db/migrations";
import { plan, planWave } from "./flowHelpers";
import { configurationContext, delegate, disposals, elapse, disposeAll, execFileMock, setup, start, status } from "./harness";
import * as sdkTesting from "@get-bb/plugin-sdk/testing";
import { provideSdk } from "./sdk";

provideSdk(sdkTesting);
vi.mock("node:child_process", async () => (await import("./execMock")).childProcessMock());
afterEach(disposeAll);
describe("chief_architect", () => {
  type State = Awaited<ReturnType<typeof setup>>;
  const PICK = { providerId: "codex", model: "gpt-6-astra", reasoningLevel: "high" };
  const ask = (extra: Record<string, unknown> = {}) => ({ question: "Who calls this?", ...extra });
  const architectSpawn = (state: State) => state.spawned.findLast((args) => args.pluginMetadata?.role === "architect");
  const architectRows = (state: State) => state.db.prepare("SELECT thread_id, chief_thread_id, role, brief, branch FROM managed_threads WHERE role='architect'").all() as { thread_id: string; chief_thread_id: string; role: string; brief: string; branch: string | null }[];
  const callRows = (state: State) => state.db.prepare("SELECT caller_thread_id, role, mode, run_id, outcome FROM chief_research_calls ORDER BY id").all() as { caller_thread_id: string; role: string | null; mode: string | null; run_id: string | null; outcome: string }[];
  /** The helper spawn command, found by its executable and stable flags, never by the prose around it. */
  const helperLine = (spawn: { prompt: unknown }) => (spawn.prompt as string).split("\n").find((line) => line.includes("bb thread spawn") && line.includes("--parent-self"))!;
  const setArchitectPick = (state: State, selection: object | null = PICK) => state.harness.behavior.callRpc("setRoleModel", { hostId: "host_1", role: "architect", selection } as never);

  /** A Chief (or a thread of another role under it) in the first project. Chief's own model is codex/gpt-6-astra, to prove the architect never inherits it. */
  async function roleThread(state: State, role: string) {
    await state.harness.behavior.setSettings({ plannerEnabled: true });
    const chief = await start(state);
    const opts = { threadId: chief.threadId, projectId: "proj_1" };
    state.live.set(chief.threadId, { ...state.live.get(chief.threadId)!, providerId: "codex" });
    state.setThreadExecution({ model: "gpt-6-astra" });
    if (role === "chief") return chief.threadId;
    if (role === "worker") return (await delegate(state, chief.threadId)).threadId;
    if (role === "planner") await state.harness.behavior.runCli(["plan", "--title", "Rework", "--mission", "Propose", "--undesigned-reason", "small fix"], opts);
    if (role === "reviewer") await state.harness.behavior.callAgentTool("chief_review", { branch: "feature/x" }, opts);
    if (role === "advisor") {
      const planner = await plan(state, chief.threadId, [planWave(1), planWave(2)]);
      await state.harness.behavior.callAgentTool("chief_consult", { planThreadId: planner.threadId, title: "Rework", mission: "Explore" }, opts);
    }
    if (role === "architect") await state.harness.behavior.callAgentTool("chief_architect", ask(), opts);
    return (await status(state)).threads.find((row) => row.role === role)!.threadId;
  }
  const call = (state: State, threadId: string, params: unknown) =>
    state.harness.behavior.callAgentTool("chief_architect", params, { threadId, projectId: "proj_1" });

  test("an active Chief's call starts one architect row with the brief, reports where it answers, and records one call row", async () => {
    const state = await setup();
    const chief = await roleThread(state, "chief");
    const reply = await call(state, chief, ask()) as string;
    const [row, ...more] = architectRows(state);
    expect(more).toEqual([]);
    expect(reply).toContain(row!.thread_id);
    expect(reply).toContain("Who calls this?");
    expect(row).toMatchObject({ role: "architect", chief_thread_id: chief, branch: null });
    const spawn = architectSpawn(state);
    expect(spawn.prompt).toContain("Who calls this?");
    expect(spawn.prompt).toContain(chief);
    expect(row.brief).toBe(spawn.prompt);
    expect(spawn.environment).toEqual({ type: "reuse", environmentId: state.live.get(chief)!.environmentId });
    expect(callRows(state)).toEqual([{ caller_thread_id: chief, role: "chief", mode: null, run_id: null, outcome: "spawned" }]);
  });

  // Contract (plan wave 1): the title is `Architect · ` plus the question clipped to 60 characters, and every brief carries stage 3.
  // Regression: a leftover Design/Research title split, or a brief that lost the design stage after the mode flag was removed.
  test("the title is Architect and the brief always has stage 3", async () => {
    const state = await setup();
    const chief = await roleThread(state, "chief");
    await call(state, chief, ask({ question: "Q".repeat(100) }));
    const spawn = architectSpawn(state);
    expect((spawn.title as string).startsWith("Architect · QQQ")).toBe(true);
    expect((spawn.title as string).slice("Architect · ".length).length).toBeLessThanOrEqual(60);
    expect((spawn.prompt as string).match(/^- Stage 3, Design:/gm)).toHaveLength(1);
  });

  // Contract: the mode is passed only to a provider that explicitly declares it. Regression: acp-agy-style providers failed the spawn on Chief's mode.
  test("an unpinned architect on a project default that declares Chief's permission mode gets the spawn mode and the helper flag", async () => {
    const state = await setup();
    state.setProjectDefaults({ providerId: "claude-code", model: "claude-opus-5" });
    await call(state, await roleThread(state, "chief"), ask());
    const spawn = architectSpawn(state);
    expect(spawn).toMatchObject({ permissionMode: "auto" });
    expect(spawn.prompt).toContain("--permission-mode auto");
  });

  test.each([
    ["a pinned provider that does not declare it", async (state: State) => { await setArchitectPick(state, { providerId: "acp-antigravity", model: "gemini-3-pro", reasoningLevel: "high" }); }],
    ["an unpinned project default that does not declare it", async (state: State) => { state.setProjectDefaults({ providerId: "acp-antigravity", model: "gemini-3-pro" }); }],
    ["no provider resolvable", async (_state: State) => {}],
  ])("%s: neither the spawn mode nor the helper flag", async (_name, arrange) => {
    const state = await setup();
    await arrange(state);
    await call(state, await roleThread(state, "chief"), ask());
    const spawn = architectSpawn(state);
    expect(spawn).not.toHaveProperty("permissionMode");
    expect(spawn.prompt).not.toContain("--permission-mode");
  });

  test("a failed provider discovery omits the mode even for a provider that would declare it", async () => {
    const state = await setup({ providerListFails: true });
    await setArchitectPick(state, { providerId: "claude-code", model: "claude-opus-5", reasoningLevel: "high" });
    await call(state, await roleThread(state, "chief"), ask());
    const spawn = architectSpawn(state);
    expect(spawn).not.toHaveProperty("permissionMode");
    expect(spawn.prompt).not.toContain("--permission-mode");
  });

  describe("model", () => {
    test("a usable architect pick runs the thread on it and the helper command carries the same flags", async () => {
      const state = await setup();
      await setArchitectPick(state);
      await call(state, await roleThread(state, "chief"), ask());
      const spawn = architectSpawn(state);
      expect(spawn).toMatchObject(PICK);
      expect(helperLine(spawn)).toContain("--provider codex --model gpt-6-astra --reasoning-level high");
      });

    // Contract: with no Research helper pick the helpers reuse the execution already resolved for the architect, with no second catalog lookup.
    // Regression: a second lookup that fails or times out launches the architect pinned while the helper command silently drops to BB's default.
    test("no helper pick: one catalog lookup for the run, and the helper command carries the architect's resolved flags", async () => {
      const state = await setup();
      await setArchitectPick(state);
      await call(state, await roleThread(state, "chief"), ask());
      expect(state.catalogReads.filter((id) => id === "codex")).toHaveLength(1);
      expect(helperLine(architectSpawn(state))).toContain("--provider codex --model gpt-6-astra --reasoning-level high");
    });

    test.each([
      ["no pick", async (_state: State) => {}],
      ["a pick whose model left the catalog", async (state: State) => { await setArchitectPick(state, { ...PICK, model: "gone" }); }],
      // Only the removed per-mode picks exist: nothing reads them at runtime.
      ["only an investigate pick in the retired per-mode table", async (state: State) => {
        state.db.prepare("INSERT INTO research_mode_models (host_id, mode, provider_id, model, reasoning_level, updated_at) VALUES ('host_1', 'investigate', 'codex', 'gpt-6-astra', 'high', 1)").run();
      }],
    ])("%s: BB's default (empty execution), no model flags in the helper command, and Chief's own model is not inherited", async (_name, arrange) => {
      const state = await setup();
      await arrange(state);
      await call(state, await roleThread(state, "chief"), ask());
      const spawn = architectSpawn(state);
      expect(spawn).not.toHaveProperty("providerId");
      expect(spawn).not.toHaveProperty("model");
      const spawnLine = helperLine(spawn);
      expect(spawnLine).toContain("--parent-self");
      expect(spawnLine).not.toContain("--provider");
      expect(spawnLine).not.toContain("--model");
      });

    // Contract: a Research helper pick moves only the helper spawn command; the architect keeps its own pick, and a cooling helper model refuses before any spawn.
    // Regression: helpers still inheriting the architect's model, or the helper pick leaking onto the architect thread.
    describe("research helper pick", () => {
      const HELPER = { providerId: "codex", model: "gpt-6-mini", reasoningLevel: "medium" };
      const setHelperPick = (state: State) => state.harness.behavior.callRpc("setRoleModel", { hostId: "host_1", role: "research-helper", selection: HELPER } as never);

      test.each([["a architect pick", true], ["no architect pick", false]])("%s: the helper command names the helper pick and the architect thread does not", async (_name, architectPick) => {
        const state = await setup();
        if (architectPick) await setArchitectPick(state);
        await setHelperPick(state);
        await call(state, await roleThread(state, "chief"), ask());
        expect(helperLine(architectSpawn(state))).toContain("--provider codex --model gpt-6-mini --reasoning-level medium");
        if (architectPick) expect(architectSpawn(state)).toMatchObject(PICK);
        else expect(architectSpawn(state)).not.toHaveProperty("providerId");
      });

      test("a cooling helper model refuses before any spawn", async () => {
        const state = await setup();
        await setArchitectPick(state);
        await setHelperPick(state);
        const chief = await roleThread(state, "chief");
        state.db.prepare("INSERT INTO provider_cooldowns (provider_id, model, until_at, reason, updated_at) VALUES ('codex', 'gpt-6-mini', ?, 'x', 0)").run(Date.now() + 600_000);
        await expect(call(state, chief, ask())).rejects.toThrow(/cooling down until \d{4}-/);
        expect(architectSpawn(state)).toBeUndefined();
      });
    });

    test("a cooling architect pick refuses before any spawn and leaves one error row", async () => {
      const state = await setup();
      await setArchitectPick(state);
      const chief = await roleThread(state, "chief");
      state.db.prepare("INSERT INTO provider_cooldowns (provider_id, model, until_at, reason, updated_at) VALUES ('codex', 'gpt-6-astra', ?, 'x', 0)").run(Date.now() + 600_000);
      await expect(call(state, chief, ask())).rejects.toThrow(/cooling down until \d{4}-/);
      expect(architectSpawn(state)).toBeUndefined();
      expect(callRows(state)).toEqual([{ caller_thread_id: chief, role: "chief", mode: null, run_id: null, outcome: "error" }]);
    });

    test("a cooling model Chief itself runs on does not block a architect on a different pick", async () => {
      const state = await setup();
      await setArchitectPick(state, { providerId: "claude-code", model: "claude-opus-5", reasoningLevel: "high" });
      const chief = await roleThread(state, "chief");
      state.db.prepare("INSERT INTO provider_cooldowns (provider_id, model, until_at, reason, updated_at) VALUES ('codex', 'gpt-6-astra', ?, 'x', 0)").run(Date.now() + 600_000);
      await expect(call(state, chief, ask())).resolves.toContain("Started Architect thread");
    });
  });

  describe("provider pre-flight", () => {
    test("refuses a provider that is not installed before any spawn, warns but starts when signed out or out of quota, and fails open otherwise", async () => {
      let usage: (args: any) => unknown = () => ({});
      const state = await setup({ usageLimits: (args) => usage(args) });
      await setArchitectPick(state);
      const chief = await roleThread(state, "chief");
      usage = () => ({ codex: { status: "not_installed" } });
      await expect(call(state, chief, ask())).rejects.toThrow(/not_installed/);
      expect(architectSpawn(state)).toBeUndefined();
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
      expect(state.spawned.filter((args) => args.pluginMetadata?.role === "architect")).toHaveLength(5);
      expect(callRows(state).map((row) => row.outcome)).toEqual(["error", "spawned", "spawned", "spawned", "spawned", "spawned"]);
    });

    test("a full window with a null resetsAt still starts and warns without a reset time", async () => {
      const state = await setup({ usageLimits: () => ({ codex: { status: "ok", windows: [{ label: "5h", usedPercent: 100, resetsAt: null }] } }) });
      await setArchitectPick(state);
      await call(state, await roleThread(state, "chief"), ask());
      expect(architectSpawn(state)).toBeDefined();
      const warning = state.harness.logEntries.find((entry) => entry.level === "warn" && entry.message.includes("5h") && entry.message.includes("100%"));
      expect(warning).toBeDefined();
      expect(warning?.message).not.toContain("null");
    });

    test.each([
      ["throws synchronously", { usageLimits: () => { throw new Error("rpc down"); } }],
      ["is absent on an older host", {}],
    ])("fails open when system.usageLimits %s", async (_case, system) => {
      const state = await setup({ system });
      await setArchitectPick(state);
      await call(state, await roleThread(state, "chief"), ask());
      expect(architectSpawn(state)).toBeDefined();
    });

    test("an unpinned architect (BB default) makes no usage check", async () => {
      const usageLimits = vi.fn(async () => ({}));
      const state = await setup({ usageLimits });
      await call(state, await roleThread(state, "chief"), ask());
      expect(usageLimits).not.toHaveBeenCalled();
    });
  });

  describe("environment", () => {
    const BRANCH = "feature/pr-head";

    test("with a branch it launches in a fresh managed worktree on it, records the branch, says so in the reply and puts the branch in no prompt", async () => {
      const state = await setup();
      const chief = await roleThread(state, "chief");
      const reply = await call(state, chief, ask({ branch: BRANCH })) as string;
      expect(reply).toContain(BRANCH);
      const spawn = architectSpawn(state);
      expect(spawn.environment).toEqual({ type: "host", hostId: expect.any(String), workspace: { type: "managed-worktree", baseBranch: { kind: "named", name: BRANCH } } });
      expect(architectRows(state)[0]!.branch).toBe(BRANCH);
    });

    test("without a branch it reuses Chief's environment and records no branch", async () => {
      const state = await setup();
      const chief = await roleThread(state, "chief");
      await call(state, chief, ask());
      expect(architectSpawn(state).environment).toEqual({ type: "reuse", environmentId: state.live.get(chief)!.environmentId });
      expect(architectRows(state)[0]!.branch).toBeNull();
    });

    test("a branch needs no reusable Chief environment, which a call without a branch does", async () => {
      const state = await setup();
      const chief = await roleThread(state, "chief");
      state.live.set(chief, { ...state.live.get(chief)!, environmentId: undefined } as any);
      await expect(call(state, chief, ask())).rejects.toThrow(/Chief's checkout cannot be shared with an Architect thread/);
      expect(architectSpawn(state)).toBeUndefined();
      await expect(call(state, chief, ask({ branch: BRANCH }))).resolves.toContain("Started Architect thread");
      expect(architectSpawn(state).environment.workspace.baseBranch).toEqual({ kind: "named", name: BRANCH });
    });
  });

  describe("who may call", () => {
    test.each(["planner", "worker", "advisor", "reviewer", "architect"])("a %s is refused, nothing spawns, and the call row names the role", async (role) => {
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
      expect(architectSpawn(state)).toBeUndefined();
      expect(execFileMock).not.toHaveBeenCalled();
      expect(callRows(state)).toEqual([
        { caller_thread_id: "thr_user", role: null, mode: null, run_id: null, outcome: "error" },
        { caller_thread_id: old, role: "chief", mode: null, run_id: null, outcome: "error" },
      ]);
    });

    test.each([{}, { question: "" }, { question: "x".repeat(4_001) }])("a malformed question %j is rejected before any row is written", async (params) => {
      const state = await setup();
      await expect(call(state, await roleThread(state, "chief"), params)).rejects.toThrow();
      expect(architectSpawn(state)).toBeUndefined();
    });
  });

  describe("switch and settings", () => {
    test("the switch gates a Chief live, through settings and setResearchSettings, and answers only { enabled }", async () => {
      const state = await setup();
      const chief = await roleThread(state, "chief");
      const off = "chief_architect is off: turn on the Architect switch in Chief's plugin settings.";
      await state.harness.behavior.setSettings({ plannerEnabled: true, researchEnabled: false });
      await expect(call(state, chief, ask())).rejects.toThrow(off);
      await state.harness.behavior.setSettings({ plannerEnabled: true, researchEnabled: true });
      await expect(call(state, chief, ask())).resolves.toContain("Started Architect thread");
      expect(await state.harness.behavior.callRpc("setResearchSettings", { enabled: false })).toEqual({ enabled: false });
      await expect(call(state, chief, ask())).rejects.toThrow(off);
      expect(await state.harness.behavior.callRpc("setResearchSettings", { enabled: true })).toEqual({ enabled: true });
      expect(callRows(state).map((row) => row.outcome)).toEqual(["error", "spawned", "error"]);
    });

    test("is on by default with no stored values, and the retired cap and timeout patches are rejected", async () => {
      const state = await setup();
      expect(await state.harness.behavior.callRpc("setResearchSettings", {})).toEqual({ enabled: true });
      await expect(state.harness.behavior.callRpc("setResearchSettings", { maxAgentCalls: 100 } as never)).rejects.toThrow();
      await expect(state.harness.behavior.callRpc("setResearchSettings", { timeoutMinutes: { survey: 5 } } as never)).rejects.toThrow();
      await expect(state.harness.behavior.callRpc("setResearchSettings", { planner: { enabled: false } } as never)).rejects.toThrow();
    });

    test("the rpc contract has no setResearchModel", async () => {
      const state = await setup();
      await expect(state.harness.behavior.callRpc("setResearchModel" as never, { hostId: "host_1", mode: "survey", selection: PICK } as never)).rejects.toThrow();
    });
  });

  describe("configure", () => {
    test("Chief gets the tool, its line and the optional-research cue only while the switch is on", async () => {
      const state = await setup();
      const threadId = await roleThread(state, "chief");
      const configured = () => state.harness.behavior.resolveAgentConfiguration(configurationContext(threadId));
      let config = await configured();
      expect(config.tools.map((tool) => tool.name)).toContain("chief_architect");
      await state.harness.behavior.callRpc("setResearchSettings", { enabled: false });
      config = await configured();
      expect(config.tools.map((tool) => tool.name)).not.toContain("chief_architect");
      expect(config.instructions).not.toContain("chief_architect");
      await state.harness.behavior.callRpc("setResearchSettings", { enabled: true });
      expect((await configured()).tools.map((tool) => tool.name)).toContain("chief_architect");
    });

    test.each(["planner", "architect", "worker", "advisor", "reviewer"])("a %s never gets chief_architect or a research instruction line", async (role) => {
      const state = await setup();
      const config = await state.harness.behavior.resolveAgentConfiguration(configurationContext(await roleThread(state, role)));
      expect(config.tools.map((tool) => tool.name)).not.toContain("chief_architect");
      expect(config.instructions).not.toContain("chief_architect");
    });
  });

  describe("report and supervision", () => {
    const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
    const alertsTo = (state: State, chief: string) => state.sent.filter((message) => message.threadId === chief).map((message) => message.input[0].text as string);

    // Contract (plan-1 step 5): a ready architect report reaches Chief as the standard report alert whose Next line says research is advisory
    // and nothing is left to review or complete (the alert shows the action as its own line). Regression: the generic "Inspect live evidence ... review, complete" line (it sends Chief to review a architect).
    test("a ready architect report alerts Chief once with the advisory Next line", async () => {
      const state = await setup();
      const chief = await roleThread(state, "chief");
      const architect = await roleThread(state, "architect");
      await state.harness.behavior.callAgentTool("chief_report", { state: "ready", result: "Callers: a.ts, b.ts." }, { threadId: architect, projectId: "proj_1" });
      const alerts = alertsTo(state, chief);
      expect(alerts).toHaveLength(1);
      expect(alerts[0]).toContain("Callers: a.ts, b.ts.");
      expect(alerts[0]).toContain(architect);
      expect(alerts[0]).not.toContain("chief_review");
      expect(alerts[0]).not.toContain("chief_complete");
    });

    // Contract (plan-1 step 5, supervision): no unread, unreported or grace-period alert is raised for a architect any more, however long it is idle
    // without reporting. Regression: a revived unreported-architect timer or alert.
    test("an idle architect that never reports raises no research-specific alert", async () => {
      const state = await setup();
      const chief = await roleThread(state, "chief");
      const architect = await roleThread(state, "architect");
      for (let i = 0; i < 4; i++) {
        elapse(3 * 60 * 60 * 1000);
        await state.supervisorCycle();
      }
      await settle();
      expect(state.db.prepare("SELECT dedupe_key FROM alert_outbox WHERE dedupe_key LIKE ?").all(`${architect}:%`)).toEqual([]);
    });

    // Contract (plan-1 step 5, sweep): the standard sweep completes a architect that reported ready once its live status is idle. Regression: a ready
    // architect row staying open in the roster, or a busy one being completed.
    test("the sweep completes a architect that reported ready and leaves a busy one open", async () => {
      const state = await setup();
      await roleThread(state, "chief");
      const architect = await roleThread(state, "architect");
      const stateOf = () => (state.db.prepare("SELECT state FROM managed_threads WHERE thread_id=?").get(architect) as { state: string }).state;
      state.live.set(architect, { ...state.live.get(architect)!, status: "active" });
      await state.harness.behavior.callAgentTool("chief_report", { state: "ready", result: "Answer." }, { threadId: architect, projectId: "proj_1" });
      await settle();
      expect(stateOf()).not.toBe("complete");
      state.live.set(architect, { ...state.live.get(architect)!, status: "idle" });
      await state.harness.behavior.emitThreadEvent("thread.idle", { thread: state.live.get(architect)!, lastAssistantText: "done" });
      await settle();
      expect(stateOf()).toBe("complete");
    });
  });

  describe("architect role model", () => {
    test("setRoleModel round-trips selections.architect, a null clears it and it stays cleared, and a pick the catalog dropped is listed unusable", async () => {
      const state = await setup();
      const host = async () => ((await state.harness.behavior.callRpc("modelConfiguration", null)) as any).hosts[0];
      expect((await host()).selections.architect).toBeNull();
      await setArchitectPick(state);
      expect((await host()).selections.architect).toEqual(PICK);
      expect((await host()).unusable).toEqual([]);
      await setArchitectPick(state, { ...PICK, model: "gone" });
      expect((await host()).unusable).toEqual(["architect"]);
      await setArchitectPick(state, null);
      expect((await host()).selections.architect).toBeNull();
      expect((await host()).unusable).toEqual([]);
      state.db.prepare("INSERT INTO research_mode_models (host_id, mode, provider_id, model, reasoning_level, updated_at) VALUES ('host_1', 'investigate', 'codex', 'gpt-6-astra', 'high', 1)").run();
      expect((await host()).selections.architect).toBeNull();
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
    await state.harness.behavior.setSettings({ plannerEnabled: true });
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
