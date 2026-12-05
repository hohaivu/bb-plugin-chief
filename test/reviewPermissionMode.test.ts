import { afterEach, describe, expect, test, vi } from "vitest";
import { readyIdle, tool } from "./flowHelpers";
import { HEAD_SHA, disposeAll, execFileMock, setup, start } from "./harness";
import { hasSpawn } from "./spawnLine";
import * as sdkTesting from "@get-bb/plugin-sdk/testing";
import { provideSdk } from "./sdk";

provideSdk(sdkTesting);
vi.mock("node:child_process", async () => (await import("./execMock")).childProcessMock());
afterEach(disposeAll);

// Contract: gate and branch reviewers (and the gate's helper lines) get Chief's mode only when the reviewer's provider declares it, through the
// production permissionModeFor and managed spawn; only the SDK (provider catalog, thread defaults, spawn) is a double.
// Regression: a provider without the mode (acp-antigravity lacks "auto") fails the spawn when the mode is passed.
describe("reviewer permission mode", () => {
  test.each([
    ["claude-code", "claude-opus-5", "auto"] as const,
    ["acp-antigravity", "gemini-3-pro", null] as const,
  ])("a reviewer pinned to %s (model %s) gets mode %s on gate and branch reviews", async (providerId, model, mode) => {
    const PR = "https://github.com/acme/shop/pull/8";
    const state = await setup({ projectPath: "/oracle/checkout" });
    execFileMock.mockImplementation(async (file: string, args: string[]) => {
      if (file === "gh" && args[0] === "pr" && args[1] === "view") return { stdout: JSON.stringify({ headRefName: "feature/x", headRefOid: HEAD_SHA, baseRefName: "main" }), stderr: "" };
      return { stdout: "", stderr: "" };
    });
    await state.harness.behavior.callRpc("setRoleModel", { hostId: "host_1", role: "reviewer", selection: { providerId, model, reasoningLevel: "high" } } as never);
    const chief = (await start(state)).threadId;
    state.setCallerPermissionMode("auto");
    await tool(state, "chief_delegate", { title: "Fix totals", mission: "Do it.", unplannedReason: "Bounded fixture", branch: "feature/x", prUrl: PR }, chief);
    const worker = (state.db.prepare(`SELECT thread_id FROM managed_threads WHERE role='worker'`).get() as any).thread_id as string;
    await readyIdle(state, worker);
    await tool(state, "chief_review", { workerThreadId: worker }, chief);
    await tool(state, "chief_review", { branch: "feature/y" }, chief);

    const reviewers = state.spawned.filter((args) => args.pluginMetadata?.role === "reviewer");
    expect(reviewers).toHaveLength(2);
    const helperLines = (reviewers[0].prompt as string).split("\n").filter(hasSpawn);
    expect(helperLines.length).toBeGreaterThan(0);
    for (const spawn of reviewers) {
      expect(spawn.providerId).toBe(providerId);
      if (mode) expect(spawn.permissionMode).toBe(mode); else expect(spawn).not.toHaveProperty("permissionMode");
    }
    for (const line of helperLines) {
      if (mode) expect(line).toContain(`--permission-mode ${mode}`); else expect(line).not.toContain("--permission-mode");
    }
  });
});
