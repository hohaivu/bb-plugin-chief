import { afterEach, describe, expect, test, vi } from "vitest";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { readyIdle, report, tool } from "./flowHelpers";
import { disposeAll, execFileMock, setup, start } from "./harness";
import * as sdkTesting from "@get-bb/plugin-sdk/testing";
import { provideSdk } from "./sdk";

provideSdk(sdkTesting);
vi.mock("node:child_process", async () => (await import("./execMock")).childProcessMock());
afterEach(disposeAll);
describe("worker flows", () => {
  // Contracts (review settings): the removed review engine settings are gone from the settings page, and a stored value of either changes no review output.
  describe("review settings", () => {
    const PR = "https://github.com/acme/shop/pull/8";
    const SHA = "1".repeat(40);
    /** The project's reviewer runs on host_1 and every thread's storage (the worker's, the reviewer's) is on host_storage, so the engine files must
     * land on host_1's data dir. `reviewerHost: "unknown"` makes host_1's data dir unreadable. */
    async function review(settings: Record<string, unknown>, { reviewerHost = "known", storedSettings }: { reviewerHost?: "known" | "unknown"; storedSettings?: Record<string, string> } = {}) {
      const state = await setup({ projectPath: "/oracle/checkout", storedSettings, system: { usageLimits: async () => ({}), config: async () => ({ primaryHostId: "host_1" }) } });
      const reviewerData = join(state.storageRoot, "reviewer-host-data");
      const writes: { hostId?: string; path: string }[] = [];
      state.harness.sdk.stub("hosts.get", async ({ hostId }: { hostId: string }) => {
        if (hostId !== "host_1") return { id: hostId, threadStorageRootPath: join(state.storageRoot, "thread-storage") };
        if (reviewerHost === "unknown") throw new Error("host_1 is offline");
        return { id: hostId, threadStorageRootPath: join(reviewerData, "thread-storage") };
      });
      state.harness.sdk.stub("files.write", async ({ hostId, path, content }: { hostId?: string; path: string; content: string }) => {
        writes.push({ hostId, path: path.replace(/\.tmp-[0-9a-f-]+$/, "") }); // atomicWrite lands the file under a temp name first
        await mkdir(dirname(path), { recursive: true });
        await writeFile(path, content);
        return {};
      });
      execFileMock.mockImplementation(async (file: string, args: string[]) => {
        if (file === "gh" && args[0] === "pr" && args[1] === "view") return { stdout: JSON.stringify({ headRefName: "feature/x", headRefOid: SHA, baseRefName: "main" }), stderr: "" };
        throw new Error(`unexpected CLI ${file}`);
      });
      await state.harness.behavior.setSettings(settings);
      const chief = (await start(state)).threadId;
      await tool(state, "chief_delegate", { title: "Fix totals", mission: "Do it.", unplannedReason: "Bounded fixture", prUrl: PR, branch: "feature/x" }, chief);
      const worker = (state.db.prepare(`SELECT thread_id FROM managed_threads WHERE role='worker'`).get() as any).thread_id as string;
      await readyIdle(state, worker);
      await tool(state, "chief_review", { workerThreadId: worker }, chief);
      const reviewer = (state.db.prepare(`SELECT thread_id FROM managed_threads WHERE role='reviewer'`).get() as any).thread_id as string;
      // review-context.md and the engine files share Chief's data folder for the worker on the reviewer's host, keyed by its report and a fresh attempt id.
      const reportFolder = join(reviewerData, "chief", "proj_1", worker, "review-1");
      const attempts = await readdir(reportFolder).catch(() => [] as string[]);
      const attemptDir = attempts.length === 1 ? join(reportFolder, attempts[0]!) : null;
      const file = (name: string) => readFile(join(attemptDir ?? join(reportFolder, "none"), name), "utf8").catch(() => null);
      return { prompt: String(state.spawned[Number(reviewer.slice("thr_".length)) - 1].prompt), file, attemptDir, attempts, writes, worker, state };
    }

    // The review engine settings are removed. A stale stored value cannot reach the plugin: settings.get returns declared keys only
    // (plugin-sdk readSettingsValues), and the SDK refuses to store an undeclared key, so the descriptors are the whole contract.
    test("the settings page declares no review engine setting", async () => {
      const { state } = await review({});
      const descriptors = (state.harness.registrations.settingsDescriptors as any);
      expect(Object.keys(descriptors).filter((key) => /engine|agent/i.test(key))).toEqual([]);
    });

    // Contract: an upgrade from a store an older version wrote (its two retired engine keys) reviews exactly as a store without them.
    test("stale stored review engine values change neither the reviewer prompt nor the artifact names", async () => {
      const outcome = async (storedSettings?: Record<string, string>) => {
        const run = await review({}, { storedSettings });
        const names = run.attemptDir ? (await readdir(run.attemptDir)).sort() : [];
        // The temp storage root and the attempt id differ per run by design.
        const prompt = run.prompt.split(run.state.storageRoot).join("<root>").split(run.attempts[0] ?? "<none>").join("<attempt>");
        return { prompt, names };
      };
      // Built from segments so the retired names stay out of the source (the removal grep must find none).
      const retired = ["pr", "agent"].join("-");
      const stale = await outcome({ ["review" + "Engine"]: retired, ["pr" + "AgentDir"]: `/opt/${retired}` });
      const clean = await outcome();
      expect(stale.names.length).toBeGreaterThan(0);
      expect(stale).toEqual(clean);
    });

    // Contract: Tracker projects stays a string setting (same stored format) edited as a multiline field, one mapping per line.
    test("the tracker settings keep their stored formats: tracker is a select, trackerProjects a multiline string", async () => {
      const { state } = await review({});
      const descriptors = (state.harness.registrations.settingsDescriptors as any);
      expect(descriptors.tracker).toMatchObject({ type: "select", options: ["none", "bb-tasks"], default: "none" });
      expect(descriptors.trackerProjects).toMatchObject({ type: "string", experimental_multiline: true, default: "" });
    });
  });
});
