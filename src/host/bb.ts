// The bb adapter: each ChiefHost member is one bb.sdk call, its result copied field by field. Timeouts and catches stay at the call sites.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { ModelSelection } from "../types";
import type { ChiefHost, HostCommands, HostThread } from "./port";

/** The `bb thread spawn` model flags for a helper on `execution`: one segment when a provider and a model are pinned, else none. */
export function modelFlags(execution: Partial<ModelSelection>): string[] {
  return execution.providerId && execution.model
    ? [`--provider ${execution.providerId} --model ${execution.model}${execution.reasoningLevel ? ` --reasoning-level ${execution.reasoningLevel}` : ""}`]
    : [];
}

const idArg = (id?: string) => (id ? ` ${id}` : "");

export const bbCommands: HostCommands = {
  spawnHelper: ({ execution = {}, permissionMode, parentNotificationsOff, title, promptFile, heredoc }) => [
    `bb thread spawn --project "$BB_PROJECT_ID" --parent-self --lifecycle-owner-thread "$BB_THREAD_ID" --environment "$BB_ENVIRONMENT_ID"`,
    ...modelFlags(execution),
    ...(permissionMode ? [`--permission-mode ${permissionMode}`] : []),
    `${parentNotificationsOff ? "--parent-notifications off " : ""}${title ? `--title "${title}" ` : ""}--prompt-file ${promptFile ? `"${promptFile}"` : "-"} --json${heredoc ? " <<'EOF' … EOF" : ""}`,
  ].join(" "),
  wait: (id, timeoutSeconds) => (id ? `bb thread wait ${id} --status idle${timeoutSeconds !== undefined ? ` --timeout ${timeoutSeconds}s` : ""}` : "bb thread wait"),
  show: (id, json) => (id ? `bb thread show ${id}${json ? " --json" : ""}` : "bb thread show"),
  tell: (id) => `bb thread tell${idArg(id)}`,
  output: (id) => `bb thread output ${id}`,
  stop: (id) => `bb thread stop ${id}`,
  archive: (id) => `bb thread archive ${id}`,
  unarchive: (id) => `bb thread unarchive ${id}`,
  retry: (id, at, reason) => `bb thread retry ${id} --send-at ${at}${reason ? ` --reason "${reason}"` : ""}`,
  envShow: (id) => `bb environment show ${id}`,
  clearStorage: (id) => `bb storage clear-thread --thread ${id} --yes`,
  chief: (sub, ...args) => ["bb chief", sub, ...args].join(" "),
  status: () => "bb status",
  pluginConfig: (key, value) => `bb plugin config chief set ${key} ${value}`,
  storageDir: "$BB_THREAD_STORAGE",
  threadIdVar: "$BB_THREAD_ID",
  toolPrefix: "mcp__bb-bridge__",
  hostName: "BB",
  cli: "bb",
};

export function createBbHost(bb: BbPluginApi): ChiefHost {
  // Read bb.sdk per call, never cached: a disposed plugin generation's handle must refuse its calls.
  const toThread = (t: Awaited<ReturnType<typeof bb.sdk.threads.get>>): HostThread => ({
    id: t.id, status: t.status, projectId: t.projectId, parentThreadId: t.parentThreadId, title: t.title, titleFallback: t.titleFallback,
    environmentId: t.environmentId, deletedAt: t.deletedAt, archivedAt: t.archivedAt, pinnedAt: t.pinnedAt, sectionId: t.sectionId,
    visibility: t.visibility, providerId: t.providerId,
    // pluginMetadata is writable by any API client, another plugin or the thread's own agent: only our own spawn proves it.
    createdByChief: t.originPluginId === bb.pluginId,
  });
  return {
    threads: {
      get: async (threadId) => toThread(await bb.sdk.threads.get({ threadId })),
      spawn: async ({ metadata, ...rest }) => toThread(await bb.sdk.threads.spawn({ ...rest, pluginMetadata: metadata })),
      // An own senderThreadId key goes through even when undefined: the SDK payload keeps the caller's key presence.
      send: async (threadId, text, opts) => {
        await bb.sdk.threads.send({ threadId, ...(Object.hasOwn(opts, "senderThreadId") ? { senderThreadId: opts.senderThreadId } : {}), mode: opts.mode, input: [{ type: "text", text, mentions: [] }] });
      },
      stop: async (threadId) => { await bb.sdk.threads.stop({ threadId }); },
      archive: async (threadId) => ({ archivedThreadIds: (await bb.sdk.threads.archive({ threadId })).archivedThreadIds }),
      metadata: async (thread) => (thread.createdByChief ? bb.sdk.threads.getPluginMetadata({ threadId: thread.id }) : null),
      list: async (query) => (await bb.sdk.threads.list(query)).map((t) => ({ id: t.id, archivedAt: t.archivedAt, deletedAt: t.deletedAt })),
      childSummary: async (threadId) => ({ unarchivedDescendantCount: (await bb.sdk.threads.childSummary({ threadId })).unarchivedDescendantCount }),
      output: async (threadId) => (await bb.sdk.threads.output({ threadId })).output,
      queued: async (threadId) => (await bb.sdk.threads.queuedMessages.list({ threadId })).map((m) => ({ content: m.content })),
      defaults: async (threadId) => {
        const d = await bb.sdk.threads.defaultExecutionOptions({ threadId });
        return d && { model: d.model, permissionMode: d.permissionMode, reasoningLevel: d.reasoningLevel };
      },
    },
    projects: {
      get: async (projectId) => {
        const p = await bb.sdk.projects.get({ projectId });
        return { id: p.id, name: p.name, sources: p.sources };
      },
      defaults: async (projectId) => {
        const d = await bb.sdk.projects.defaultExecutionOptions({ projectId });
        return d && { providerId: d.providerId, model: d.model, permissionMode: d.permissionMode, reasoningLevel: d.reasoningLevel };
      },
      readFile: async (projectId, path) => {
        const f = await bb.sdk.projects.fileContent({ projectId, path });
        return { content: f.content, contentEncoding: f.contentEncoding };
      },
    },
    environments: {
      get: async (environmentId) => {
        const e = await bb.sdk.environments.get({ environmentId });
        return {
          id: e.id, hostId: e.hostId, path: e.path, defaultBranch: e.defaultBranch, isWorktree: e.isWorktree, branchName: e.branchName,
          workspaceProvisionType: e.workspaceProvisionType, status: e.status, hostLifecycle: e.hostLifecycle,
          lifecycle: e.lifecycle && { phase: e.lifecycle.phase, teardown: e.lifecycle.teardown },
        };
      },
    },
    machines: {
      primaryId: async () => (await bb.sdk.system.config()).primaryHostId,
      list: async () => (await bb.sdk.hosts.list()).map((h) => ({ id: h.id, name: h.name, status: h.status })),
    },
    commands: bbCommands,
  };
}
