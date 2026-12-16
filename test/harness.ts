import { access, mkdir, mkdtemp, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, test, vi } from "vitest";
import { type PluginAgentConfigurationContext } from "@get-bb/plugin-sdk";
import plugin from "../server";
import { MIGRATIONS } from "../src/db/migrations";
import { managedSkills } from "../src/core/roles";
import { reviewBrief } from "../src/review/reviewBrief";
import { sdk } from "./sdk";
import { bbCommands } from "../src/host/bb";
import { execFileMock } from "./execMock";
export { execFileMock };

// Every skill dir the plugin ships: managedSkills (roles.ts) selects from these, and the fake host throws on an unknown id.
export const AGENT_SKILL_IDS = ["chief", "coordinator", "chief-worker", "chief-role-read-only", "chief-role-worker", "chief-role-reviewer", "chief-role-designer", "chief-role-spec-writer"];

// gh pr view --json headRefName,headRefOid,baseRefName: the pull request's head branch, pinned commit and base.
export const HEAD_SHA = "a".repeat(40);
export const ghHead = (branch: string) => JSON.stringify({ headRefName: branch, headRefOid: HEAD_SHA, baseRefName: "main" });

/** The native-design line a reviewer prompt renders for feature work, with and without reshape: the line each render adds to the feature:false render of the same input. */
export const nativeLines = () => {
  const target = { threadId: "thr_a", title: "Task", prUrl: null, branch: "feature/a", reportSeq: 1, hasResult: true, reportPath: "/r/a.md", head: null };
  const render = (feature: boolean, reshape: boolean) => reviewBrief({
    worker: { ...target, kind: null, brief: null, reported: "Done" }, targets: [target], wavePaths: [], chain: [], contractLines: [], recordedLines: [],
    previous: null, chiefThreadId: "thr_c", contextPath: null, feature, reshape, commands: bbCommands,
  }).prompt.split("\n");
  const none = render(false, false);
  const added = (lines: string[]) => {
    const extra = lines.filter((line) => !none.includes(line));
    if (extra.length !== 1) throw new Error(`expected one native line, got ${extra.length}`);
    return extra[0]!;
  };
  return { full: added(render(true, true)), noReshape: added(render(true, false)) };
};
/** Every stored alert ends with `[alert <10 hex>]` (COORD-11). Returns the text before that line and throws when the marker is missing, so an oracle comparing alert text still proves the marker. */
export const withoutAlertMarker = (text: string) => {
  const marker = /\n\[alert [0-9a-f]{10}\]$/;
  if (!marker.test(text)) throw new Error(`alert has no trailing marker: ${text.slice(-80)}`);
  return text.replace(marker, "");
};

/** Moves the wall clock forward: a failed alert waits 30 s before its first retry (COORD-11). disposeAll restores the real clock. */
export const elapse = (ms: number) => vi.setSystemTime(Date.now() + ms);
export const disposals: Array<() => Promise<void>> = [];
export const disposeAll = async () => {
  vi.useRealTimers();
  // launch writes the brief in the background: let it land before the plugin is disposed, or its stale-handle warning reaches the next test's fetch.
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
  while (disposals.length) await disposals.pop()!();
  execFileMock.mockReset();
};
// Every plan test needs a NOT-doing heading, so a single fixture keeps the wording pinned in one place.
export const PLAN_FIXTURE = "# Plan\n\n## Contracts to verify\n- Totals stay non-negative\n\n## What we're NOT doing\n- x";
export const wave = (n: number, text = "Do the work.") => `# Wave ${n}\n${text}\n\n## Contracts to verify\n- Wave ${n} keeps its invariant`;
// A plan worker's ready report must carry a Deviations heading.
export const NO_DEVIATIONS = "\n\n## Deviations from plan\nNone";
// Plan files are artifacts of the data dir: <dataDir>/chief/<project>/<planner>/plan-<n>.md.
export const planFile = (state: { storageRoot: string }, plannerThreadId: string, n: number) => join(state.storageRoot, "chief", "proj_1", plannerThreadId, `plan-${n}.md`);

export function configurationContext(threadId: string, projectId = "proj_1", name = projectId === "proj_1" ? "Asha" : "Second"): PluginAgentConfigurationContext {
  return {
    thread: { id: threadId, title: null, parentThreadId: null, sourceThreadId: null },
    project: { id: projectId, kind: "standard", name, gitRemoteUrl: null },
    environment: { id: "env_1", name: "worktree", path: "/tmp/worktree", workspaceProvisionType: "managed-worktree", branchName: "chief/test" },
    host: { id: "host_1", name: "Local" },
    provider: { id: "codex", model: "model", capabilities: { supportsNativeUserQuestion: false } },
    origin: { kind: null, pluginId: "chief" },
  };
}

export function catalogModel(model: string, reasoningEfforts = ["medium", "high"], isDefault = false) {
  return {
    id: model,
    model,
    displayName: model,
    description: "",
    isDefault,
    defaultReasoningEffort: "medium",
    supportedReasoningEfforts: reasoningEfforts.map((reasoningEffort) => ({ reasoningEffort, description: "" })),
  };
}

export async function setup(options: { /** projects.get rejects these ids, as the host does for a project that does not exist. */ missingProjects?: string[]; rules?: string; hostStatus?: string; providerAvailable?: boolean; /** providers.list rejects, as when discovery is down. */ providerListFails?: boolean; /** The plugin build under test; defaults to this checkout (the base-preservation tests pass the 95aa7df build). */ module?: typeof plugin; projectPath?: string; pluginId?: string; usageLimits?: (args: any) => unknown; system?: object;
  /** tabs.update fails this many times from the start, so a plugin start can meet it. */
  failTabsUpdates?: number;
  /** threadSections.list and projects.fileContent await this first, as when the host daemon is not connected yet. */
  onHostRead?: () => Promise<void>;
  /** The host accepts writes and reads under <data dir>/chief/heavy/ and <data dir>/chief/guard/ on host_1, so heavy-command slots and the command guard can be published; without it that publish fails, as for any other host_1 path. */
  heavyFiles?: boolean;
  /** Runs on the migrated database right before the plugin starts: seeds state a restart would find. */
  seed?: (ctx: { bb: any; db: any; live: Map<string, any>; tabsStore: Map<string, { revision: number; tabs: any[] }> }) => void;
  /** Runs in every tabs.get after it read its snapshot, before it returns it: a hook may race a write or never settle. */
  onTabsGet?: (ctx: { threadId: string; call: number; tabsStore: Map<string, { revision: number; tabs: any[] }> }) => Promise<void> | void,
  /** Runs in every threads.getPluginMetadata before it answers: a hook may hold the spawn-recovery lookup open while a launch lands. */
  onPluginMetadata?: (threadId: string) => Promise<void> | void,
  /** Runs in every files.read before it reads the file; a hook may throw, as the host does on a transient read failure. */
  onFileRead?: (path: string) => Promise<void> | void,
  /** Runs in every threads.spawn before it answers: a hook may change state while a thread is starting. */
  onSpawn?: () => Promise<void> | void,
  /** Runs in every threads.storageLocation before it answers: a hook may throw `HTTP 409: ...` as bb does while a new environment provisions. */
  onStorageLocation?: (threadId: string) => Promise<void> | void,
  /** Spawned thread ids are `thr_` plus ten zero-padded digits (14 characters, as real ids), not `thr_<n>`: length-bounded outputs depend on it. */
  realWidthIds?: boolean;
  /** Values already in the plugin's settings store at start, written below the SDK's settings-update validator, as an older plugin version left them. */
  storedSettings?: Record<string, string | number | boolean> } = {}) {
  const storageRoot = await mkdtemp(join(tmpdir(), "chief-plan-"));
  let section: { id: string; name: string; createdAt: number; updatedAt: number } | null = null;
  let spawnIndex = 0;
  let sendFailures = 0;
  let spawnFailures = 0;
  let callerPermissionMode = "auto";
  let threadExecution: { model?: string } | null | undefined = null;
  let executionLookupFails = false;
  let projectDefaults: { providerId: string; model: string } | null = null;
  let projectDefaultsReads = 0;
  let getFailures = new Map<string, string[]>();
  let patch = "diff --git a/totals.ts b/totals.ts\n+const total = subtotal - discount;";
  let updateFailures = new Map<string, number>();
  const live = new Map<string, any>();
  const pluginMetadataStore = new Map<string, any>();
  const queuedMessagesStore = new Map<string, any[]>();
  const sent: any[] = [];
  const eventsStore = new Map<string, any[]>();
  const spawned: any[] = [];
  const stopped: string[] = [];
  const catalogReads: (string | undefined)[] = [];
  let catalogGate: Promise<void> | null = null;
  const tabsStore = new Map<string, { revision: number; tabs: any[] }>();
  let tabsUpdateFailures = options.failTabsUpdates ?? 0;
  let failedWrites: RegExp | null = null;
  let failedStops = 0;
  let tabsGets = 0;
  const tabsUpdates: Array<{ threadId: string; expectedRevision: number; tabs: any[] }> = [];
  const archivedEnvs: string[] = [];
  const archivedThreads: string[] = [];
  // Clean, on feature/x, and pushed (origin/feature/x exists with nothing ahead).
  const envStatus = (mergeBaseBranch?: string): any => ({
    outcome: "available",
    workspace: {
      workingTree: { hasUncommittedChanges: false, files: [] },
      checkout: { kind: "branch", branchName: "feature/x" },
      mergeBase: mergeBaseBranch ? { baseRef: "abc", aheadCount: 0, behindCount: 0 } : null,
    },
  });
  const { bb, harness } = sdk.createFakePluginHost({
    pluginId: options.pluginId ?? "chief",
    settings: options.storedSettings,
    agentSkillIds: AGENT_SKILL_IDS,
    sdk: {
      system: options.system ?? { usageLimits: async (args: any) => options.usageLimits?.(args) ?? {}, config: async () => ({ primaryHostId: "host_1" }) },
      threadSections: {
        list: async () => { await options.onHostRead?.(); return section ? [section] : []; },
        create: async ({ name }: { name: string }) => section = { id: "sec_chief", name, createdAt: 1, updatedAt: 1 },
      },
      projects: {
        get: async ({ projectId }: { projectId: string }) => options.missingProjects?.includes(projectId) ? Promise.reject(new Error("not found")) : ({
          id: projectId,
          name: projectId === "proj_1" ? "Asha" : "Second",
          kind: "standard",
          ...(options.projectPath ? { sources: [{ path: options.projectPath, hostId: "host_1", isDefault: true }] } : {}),
        }),
        fileContent: async () => { await options.onHostRead?.(); if (options.rules === undefined) throw new Error("missing"); return { content: options.rules, contentEncoding: "utf8" }; },
        defaultExecutionOptions: async () => { projectDefaultsReads += 1; return projectDefaults; },
      },
      hosts: { get: async () => ({ id: "host_storage", threadStorageRootPath: join(storageRoot, "thread-storage") }), list: async () => [{ id: "host_1", name: "Local", status: options.hostStatus ?? "connected" }] },
      // Thread storage sits on host_storage, not this machine: a plan must be written through it.
      files: {
        write: async ({ hostId, path, content }: { hostId?: string; path: string; content: string }) => {
          if (failedWrites?.test(path)) throw new Error(`write refused for ${path}`);
          // A reviewer's attempt folder (review-<report>/<attempt>/) is written on the host the reviewer runs on, here host_1; every other file goes to host_storage.
          const attemptFolder = /\/review-\d+\/[0-9a-f]{8}\//.test(path);
          // A brief's Chief artifact copy goes to the project's host (host_1) without asking for the thread's storage location.
          const briefArtifact = /\/brief\.md\.tmp-/.test(path);
          const heavyFolder = options.heavyFiles && /\/chief\/(heavy|guard)\//.test(path);
          if (hostId !== "host_storage" && !((attemptFolder || briefArtifact || heavyFolder) && hostId === "host_1")) throw new Error(`wrote ${path} to host ${hostId}`);
          await mkdir(dirname(path), { recursive: true });
          await writeFile(path, content);
          return {};
        },
        read: async ({ path }: { path: string }) => { await options.onFileRead?.(path); return { content: await readFile(path, "utf8") }; },
        // The real host refuses an existing destination (no overwrite flag); node rename would silently replace it.
        move: async ({ sourcePath, destinationPath }: { sourcePath: string; destinationPath: string }) => {
          if (await access(destinationPath).then(() => true, () => false)) throw new Error(`HTTP 502: Destination already exists: ${destinationPath}`);
          await rename(sourcePath, destinationPath);
          return {};
        },
        // One file, not recursive; a missing path errors, as on the host.
        remove: async ({ path }: { path: string }) => { await unlink(path); return {}; },
      },
      environments: {
        get: async ({ environmentId }: { environmentId: string }) => ({
          id: environmentId, hostId: "host_1", path: `/repo/builder/${environmentId}`, workspaceProvisionType: environmentId.startsWith("env_worker") ? "managed-worktree" : null, isWorktree: environmentId.startsWith("env_worker"),
        }),
        status: async ({ mergeBaseBranch }: { mergeBaseBranch?: string }) => envStatus(mergeBaseBranch),
        archiveThreads: async ({ environmentId }: { environmentId: string }) => {
          archivedEnvs.push(environmentId);
          return { ok: true, archivedThreadIds: [...live.values()].filter((t) => t.environmentId === environmentId).map((t) => t.id) };
        },
        diffFiles: async () => ({ outcome: "available", files: [{ path: "totals.ts" }] }),
        diffPatch: async () => ({ outcome: "available", patches: [{ patch, truncated: false }] }),
      },
      providers: {
        list: async () => options.providerListFails ? Promise.reject(new Error("provider discovery down")) : [
          { id: "codex", displayName: "Codex", available: options.providerAvailable ?? true, capabilities: { permissionModes: ["accept-edits", "auto", "full"] } },
          { id: "claude-code", displayName: "Claude Code", available: true, capabilities: { permissionModes: ["accept-edits", "auto", "full"] } },
          { id: "acp-antigravity", displayName: "Antigravity", available: true, capabilities: { permissionModes: ["accept-edits", "full"] } },
        ],
        models: async (args?: { providerId?: string }) => {
          catalogReads.push(args?.providerId);
          await catalogGate;
          return {
            modelLoadError: null,
            providers: [],
            selectedOnlyModels: [],
            models: args?.providerId === "acp-antigravity" ? [catalogModel("gemini-3-pro", ["medium", "high"], true)]
              : args?.providerId === "claude-code"
              ? [catalogModel("claude-opus-5", ["medium", "high"], true)]
              : [catalogModel("gpt-6-astra", ["medium", "high"], true), catalogModel("gpt-6-mini", ["medium"])],
          };
        },
      },
      threads: {
        events: { list: async ({ threadId }: { threadId: string }) => eventsStore.get(threadId) ?? [] },
        defaultExecutionOptions: async () => executionLookupFails ? Promise.reject(new Error("execution options unavailable")) : threadExecution === undefined ? null : ({ permissionMode: callerPermissionMode, ...(threadExecution ?? {}) }),
        spawn: async (args: any) => {
          if (spawnFailures > 0) { spawnFailures -= 1; throw new Error("spawn refused"); }
          await options.onSpawn?.();
          spawned.push(args);
          spawnIndex += 1;
          const id = options.realWidthIds ? `thr_${String(spawnIndex).padStart(10, "0")}` : `thr_${spawnIndex}`;
          const thread = sdk.makeThreadResponse({
            id,
            projectId: args.projectId,
            // Each fresh worktree is its own environment (the first is env_worker); reuse keeps the given one.
            environmentId: args.environment.type === "project-default" ? `env_default_${spawnIndex}`
              : args.environment.type === "reuse" ? args.environment.environmentId
              : [...live.values()].some((t) => t.environmentId === "env_worker") ? `env_worker_${spawnIndex}` : "env_worker",
            title: args.title,
            sectionId: args.sectionId,
            visibility: args.visibility,
            status: "idle",
            // Seeding pluginMetadata always attributes the new thread to this plugin.
            originPluginId: args.pluginMetadata ? "chief" : null,
            parentThreadId: args.parentThreadId ?? null,
          });
          live.set(id, thread);
          if (args.pluginMetadata) pluginMetadataStore.set(id, args.pluginMetadata);
          // A fresh planner's ready report needs its fact report; tests that exercise the refusal remove it.
          if (String(args.title ?? "").startsWith("Plan · ")) {
            await mkdir(join(storageRoot, id), { recursive: true });
            await writeFile(join(storageRoot, id, "facts.md"), "## Facts\n- fixture fact\n");
          }
          return thread;
        },
        list: async ({ environmentId, archived, includeHidden }: { environmentId: string; archived?: boolean; includeHidden?: boolean }) => {
          return [...live.values()].filter((t) => t.environmentId === environmentId
            && (archived !== false || !t.archivedAt) && (includeHidden || t.visibility !== "hidden"));
        },
        archive: async ({ threadId }: { threadId: string }) => { archivedThreads.push(threadId); return { ok: true }; },
        getPluginMetadata: async ({ threadId }: { threadId: string }) => { await options.onPluginMetadata?.(threadId); return pluginMetadataStore.get(threadId) ?? {}; },
        storageLocation: async ({ threadId }: { threadId: string }) => {
          await options.onStorageLocation?.(threadId);
          return { hostId: "host_storage", storageRootPath: join(storageRoot, threadId) };
        },
        get: async ({ threadId }: { threadId: string }) => {
          const failure = getFailures.get(threadId)?.shift();
          if (failure !== undefined) throw new Error(failure);
          const thread = live.get(threadId);
          if (!thread) throw new Error("not found");
          return thread;
        },
        update: async ({ threadId, ...changes }: any) => {
          const failures = updateFailures.get(threadId) ?? 0;
          if (failures > 0) {
            updateFailures.set(threadId, failures - 1);
            throw new Error("transient update");
          }
          const current = live.get(threadId);
          if (!current) throw new Error("not found");
          const next = { ...current, ...changes };
          live.set(threadId, next);
          return next;
        },
        send: async (args: any) => {
          if (sendFailures > 0) {
            sendFailures -= 1;
            throw new Error("transient send");
          }
          sent.push(args);
          return { ok: true, delivery: "sent" as const };
        },
        output: async ({ threadId }: { threadId: string }) => ({ output: `last output from ${threadId}` }),
        tabs: {
          get: async ({ threadId }: { threadId: string }) => {
            const snapshot = structuredClone(tabsStore.get(threadId) ?? { revision: 0, tabs: [] });
            tabsGets += 1;
            await options.onTabsGet?.({ threadId, call: tabsGets, tabsStore });
            return snapshot;
          },
          update: async ({ threadId, expectedRevision, tabs }: any) => {
            tabsUpdates.push({ threadId, expectedRevision, tabs });
            if (tabsUpdateFailures > 0) { tabsUpdateFailures -= 1; throw new Error("tabs update failed"); }
            const current = tabsStore.get(threadId) ?? { revision: 0, tabs: [] };
            if (current.revision !== expectedRevision) throw new Error("revision conflict");
            const next = { revision: current.revision + 1, tabs };
            tabsStore.set(threadId, next);
            return next;
          },
        },
        queuedMessages: {
          list: async ({ threadId }: { threadId: string }) => queuedMessagesStore.get(threadId) ?? [],
        },
        stop: async ({ threadId }: { threadId: string }) => {
          if (failedStops > 0) { failedStops -= 1; throw new Error(`stop refused for ${threadId}`); }
          stopped.push(threadId);
          live.set(threadId, { ...live.get(threadId)!, status: "idle" });
          return { ok: true as const };
        },
      },
    },
  });
  if (options.seed) {
    bb.storage.migrate(bb.storage.database(), MIGRATIONS);
    options.seed({ bb, db: bb.storage.database(), live, tabsStore });
  }
  await (options.module ?? plugin)(bb);
  disposals.push(() => harness.lifecycle.dispose());
  async function supervisorCycle() {
    const service = harness.behavior.runService("supervisor");
    await new Promise((resolve) => setTimeout(resolve, 15));
    service.controller.abort();
    await service.done;
  }

  return {
    harness,
    db: bb.storage.database(),
    storageRoot,
    spawned,
    sent,
    seedEvents: (threadId: string, events: any[]) => eventsStore.set(threadId, events),
    stopped,
    live,
    catalogReads,
    /** Holds every catalog read until the returned release runs. */
    pauseCatalog() { let release!: () => void; catalogGate = new Promise((resolve) => { release = () => { catalogGate = null; resolve(); }; }); return release; },
    archivedEnvs,
    archivedThreads,
    section: () => section,
    failNextGet(threadId: string, message = "transient get") { getFailures.set(threadId, [...(getFailures.get(threadId) ?? []), message]); },
    failNextUpdate(threadId: string) { updateFailures.set(threadId, (updateFailures.get(threadId) ?? 0) + 1); },
    failNextSend() { sendFailures += 1; },
    /** The next threads.spawn call rejects before it creates a thread. */
    failNextSpawn() { spawnFailures += 1; },
    setCallerPermissionMode(mode: string) { callerPermissionMode = mode; },
    /** Makes every threads.defaultExecutionOptions lookup reject. */
    failExecutionLookups() { executionLookupFails = true; },
    /** undefined makes defaultExecutionOptions resolve null. */
    setThreadExecution(next: { model?: string } | null | undefined) { threadExecution = next; },
    setProjectDefaults(next: { providerId: string; model: string } | null) { projectDefaults = next; },
    projectDefaultsReads: () => projectDefaultsReads,
    tabs: (threadId: string) => tabsStore.get(threadId)?.tabs ?? [],
    tabsGets: () => tabsGets,
    tabsUpdates,
    seedTabs(threadId: string, tabs: any[]) { tabsStore.set(threadId, { revision: 7, tabs }); },
    failTabsUpdates(count: number) { tabsUpdateFailures = count; },
    /** Every file write to a path matching `pattern` fails until it is set to null. */
    failWritesMatching(pattern: RegExp | null) { failedWrites = pattern; },
    /** The next `count` threads.stop calls reject. */
    failNextStops(count = 1) { failedStops = count; },
    setPatch(next: string) { patch = next; },
    seedQueuedMessage(threadId: string, text: string) {
      const existing = queuedMessagesStore.get(threadId) ?? [];
      existing.push({ content: [{ type: "text", text, mentions: [] }] });
      queuedMessagesStore.set(threadId, existing);
    },
    seedPluginMetadata(threadId: string, metadata: any) { pluginMetadataStore.set(threadId, metadata); },
    addLive(threadId: string, projectId: string, title = "Existing thread", originPluginId: string | null = null) {
      live.set(threadId, sdk.makeThreadResponse({
        id: threadId,
        projectId,
        environmentId: `env_${threadId}`,
        title,
        sectionId: null,
        visibility: "visible",
        status: "idle",
        originPluginId,
      }));
    },
    supervisorCycle,
  };
}

export async function start(state: Awaited<ReturnType<typeof setup>>, projectId = "proj_1") {
  const result = await state.harness.behavior.runCli(["start", "--project", projectId, "--json"]);
  expect(result.exitCode).toBe(0);
  return JSON.parse(result.stdout!) as { threadId: string; created: boolean };
}

export async function delegate(
  state: Awaited<ReturnType<typeof setup>>,
  chiefThreadId: string,
  title = "Fix checkout totals",
  forge?: { branch?: string; issueUrl?: string; prUrl?: string; replaces?: string; kind?: string },
) {
  const result = await state.harness.behavior.runCli([
    "delegate", "--title", title, "--mission", "Correct and verify totals", "--criteria", "Regression passes",
    ...(forge?.branch ? ["--branch", forge.branch] : []),
    ...(forge?.issueUrl ? ["--issue-url", forge.issueUrl] : []),
    ...(forge?.prUrl ? ["--pr-url", forge.prUrl] : []),
    ...(forge?.replaces ? ["--replaces", forge.replaces] : ["--unplanned-reason", "Bounded test fixture"]),
    ...(forge?.kind ? ["--kind", forge.kind] : []),
    "--json",
  ], { threadId: chiefThreadId, projectId: state.live.get(chiefThreadId)!.projectId });
  expect(result.exitCode, result.stderr).toBe(0);
  return JSON.parse(result.stdout!) as { threadId: string; projectId: string };
}

// Opt-in plan review: Chief starts one advisor on a plan and it approves.
export async function approvePlan(state: Awaited<ReturnType<typeof setup>>, chiefThreadId: string, planThreadId: string) {
  const chiefCtx = { threadId: chiefThreadId, projectId: "proj_1" };
  await state.harness.behavior.callAgentTool("chief_consult", { planThreadId, title: "Plan", mission: "Review this plan before delegation" }, chiefCtx);
  const advisor = (await status(state)).threads.filter((row) => row.role === "advisor").at(-1)!;
  await state.harness.behavior.callAgentTool("chief_report", { state: "ready", result: "The plan is sound.", verdict: "approve" }, { threadId: advisor.threadId, projectId: "proj_1" });
}

// A plan wave delegated the way the server stored one before a chain shared one branch: a worker row of its own, on its own branch.
// chief_delegate now refuses to build one (a later wave of a chain replaces its chain's worker), so a test of the legacy stacked
// graph seeds the row directly: an unplanned worker, stamped with its plan wave. The thread store reloads its row cache on its
// next write (the next delegate or report), which every caller below makes before it reads the row back.
export async function legacyWave(state: Awaited<ReturnType<typeof setup>>, chiefThreadId: string, planThreadId: string, n: number, branch: string, title = `Wave ${n} work`) {
  const result = await state.harness.behavior.runCli([
    "delegate", "--title", title, "--mission", "Do it", "--unplanned-reason", "Legacy stacked fixture", "--branch", branch, "--json",
  ], { threadId: chiefThreadId, projectId: "proj_1" });
  expect(result.exitCode).toBe(0);
  const { threadId } = JSON.parse(result.stdout!) as { threadId: string };
  state.db.prepare("UPDATE managed_threads SET plan_thread_id=?, plan_wave=?, unplanned_reason=NULL WHERE thread_id=?").run(planThreadId, n, threadId);
  return { threadId };
}

// chief_review answers `Started|Using existing “<title>” in thread <id>.` for a branch review; the retired `bb chief review` CLI answered JSON with these fields.
export async function chiefReview(state: Awaited<ReturnType<typeof setup>>, chiefThreadId: string, params: { workerThreadId?: string; branch?: string; pullRequest?: string }) {
  const text = await state.harness.behavior.callAgentTool("chief_review", params, { threadId: chiefThreadId, projectId: "proj_1" }) as string;
  // A worker's gate answers `Review gate <key> pinned ... Started reviewer <id>.` or `The review gate <key> already runs reviewer <id>; nothing started.`
  // threadId is the gate's reviewer; created is true when a reviewer was started.
  const gate = /(?:Started reviewer (\S+?)\.|already runs reviewer (\S+?);)/.exec(text);
  if (gate) {
    const threadId = (gate[1] ?? gate[2])!;
    const title = (state.db.prepare("SELECT title FROM managed_threads WHERE thread_id=?").get(threadId) as { title: string }).title;
    return { text, title, threadId, created: gate[1] != null };
  }
  const match = /^(?:Started|Using existing) “(.*)” in thread (\S+?)\./.exec(text);
  if (!match) throw new Error(`chief_review answered: ${text}`);
  return { text, title: match[1]!, threadId: match[2]!, created: text.startsWith("Started") };
}

// A reviewer's ready report must carry findings: [] for an approve and a blocking entry for request_changes.
/** The review-context.md a reviewer reads: the brief, the worker's report and any earlier review travel there, not in the prompt. */
export const reviewContextOf = async (state: { spawned: { prompt?: string }[] }, reviewerThreadId: string) => {
  // The reviewer's prompt names the absolute path the context was written to before the launch (thr_<n> is the n-th spawn).
  const prompt = state.spawned[Number(reviewerThreadId.slice("thr_".length)) - 1]?.prompt ?? "";
  const path = /`([^`]+review-context\.md)`/.exec(prompt)?.[1];
  if (!path) throw new Error(`the prompt of ${reviewerThreadId} names no review-context.md`);
  return readFile(path, "utf8");
};
export const latestReviewContext = async (state: Awaited<ReturnType<typeof setup>>) =>
  reviewContextOf(state, (await status(state)).threads.filter((row) => row.role === "reviewer").at(-1)!.threadId);
export const APPROVE = { verdict: "approve", findings: [] } as const;
export const REQUEST_CHANGES = { verdict: "request_changes", findings: [{ file: "totals.ts", line: 1, severity: "blocking", message: "Totals go negative." }] } as const;

// Completing work needs a passed review gate, or skipReview. A test that is not about the gate closes its worker out with skipReview.
export const CLOSE_OUT = { skipReview: "review is not under test here" };
export async function completeWorker(state: Awaited<ReturnType<typeof setup>>, chiefThreadId: string, threadId: string, extra: Record<string, unknown> = {}) {
  // skipReview needs a ready report to skip a review of.
  if (!state.db.prepare("SELECT 1 FROM managed_threads WHERE thread_id=? AND last_report_state='ready'").get(threadId)) {
    await state.harness.behavior.callAgentTool("chief_report", { state: "ready", result: `Done${NO_DEVIATIONS}` }, { threadId, projectId: "proj_1" });
  }
  return state.harness.behavior.callAgentTool("chief_complete", { threadId, ...CLOSE_OUT, ...extra }, { threadId: chiefThreadId, projectId: "proj_1" });
}

export async function status(state: Awaited<ReturnType<typeof setup>>) {
  return state.harness.behavior.callRpc("status", null);
}

// A two-wave schedule (wave 1 carrying the required "What
// we're NOT doing" section) shared by every delegate()-from-plan test below.
export async function planTwoWaves(state: Awaited<ReturnType<typeof setup>>, chiefThreadId: string) {
  await state.harness.behavior.runCli(
    ["plan", "--title", "Rework checkout", "--mission", "Propose how to fix totals"],
    { threadId: chiefThreadId, projectId: state.live.get(chiefThreadId)!.projectId },
  );
  const planner = (await status(state)).threads.find((row) => row.role === "planner" && row.chiefThreadId === chiefThreadId)!;
  await state.harness.behavior.callAgentTool("chief_report", {
    state: "ready",
    result: "Two waves: schema, then its API.",
    plan: [
      { body: PLAN_FIXTURE, dependsOn: [] },
      { body: wave(2), dependsOn: [1] },
    ],
  }, { threadId: planner.threadId, projectId: state.live.get(chiefThreadId)!.projectId });
  return {
    planner,
    path1: planFile(state, planner.threadId, 1),
    path2: planFile(state, planner.threadId, 2),
  };
}


export function rowOf(state: { db: any }, id: string) {
  return state.db.prepare("SELECT * FROM managed_threads WHERE thread_id=?").get(id) as any;
}

