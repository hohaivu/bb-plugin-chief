// The outbound host port: what Chief asks of the agent host. Types only; src/host/bb.ts implements it for bb.
import type { ModelSelection } from "../types";

export type ThreadStatus = "error" | "active" | "idle" | "pending" | "starting" | "stopping";

export interface HostThread {
  id: string;
  status: ThreadStatus;
  projectId: string;
  parentThreadId: string | null;
  title: string | null;
  titleFallback: string | null;
  environmentId: string | null;
  deletedAt: number | null;
  archivedAt: number | null;
  pinnedAt: number | null;
  sectionId: string | null;
  visibility: "hidden" | "visible";
  providerId: string;
  /** True when this plugin spawned the thread: the adapter's trust check for `threads.metadata`. */
  createdByChief: boolean;
}

/** The three environment shapes Chief spawns into. */
export type HostSpawnEnvironment =
  | { type: "project-default" }
  | { type: "reuse"; environmentId: string }
  | { type: "host"; hostId: string; workspace: { type: "managed-worktree"; baseBranch: { kind: "named"; name: string } | { kind: "default" } } };

export interface HostSpawnInput {
  projectId: string;
  environment: HostSpawnEnvironment;
  sectionId?: string;
  parentThreadId?: string;
  visibility?: "hidden" | "visible";
  title: string;
  providerId?: string;
  model?: string;
  reasoningLevel?: string;
  permissionMode?: PermissionMode;
  lifecycleOwnerThreadId?: string;
  parentNotifications?: "stuck" | "off";
  prompt: string;
  metadata?: Record<string, string | null>;
}

/** One row of a thread list: what the cleanup closure check reads. */
export interface HostThreadSummary {
  id: string;
  archivedAt: number | null;
  deletedAt: number | null;
}

export interface HostThreadQuery {
  parentThreadId?: string;
  sourceThreadId?: string;
  includeHidden?: boolean;
  limit?: number;
}

export interface HostChildSummary {
  unarchivedDescendantCount: number;
}

export interface HostQueuedMessage {
  content: { type: string; text?: string }[];
}

export type PermissionMode = "auto" | "full" | "accept-edits";

export interface HostThreadDefaults {
  model: string;
  permissionMode: PermissionMode;
  reasoningLevel: string;
}

export interface HostProjectDefaults extends HostThreadDefaults {
  providerId: string;
}

export interface HostProject {
  id: string;
  name: string;
  sources: { hostId: string; isDefault: boolean; path: string }[];
}

export interface HostFile {
  content: string;
  contentEncoding: "base64" | "utf8";
}

export interface HostEnvironment {
  id: string;
  hostId: string;
  path: string | null;
  defaultBranch: string | null;
  isWorktree: boolean;
  branchName: string | null;
  workspaceProvisionType: "managed-worktree" | "personal" | "unmanaged" | null;
  status: "error" | "ready" | "destroyed" | "provisioning" | "creating";
  hostLifecycle: "active" | "removed" | "cleanup-failed" | "removing";
  lifecycle: {
    phase: "active" | "destroyed" | "retiring" | "teardown";
    teardown: { status: "failed" | "running" | "removed"; message?: string } | null;
  };
}

/** One thread event: the fields the alert, inspect and observe readers use. */
export interface HostEvent {
  type: string;
  seq: number | string;
  createdAt: number;
  data: Record<string, any>;
}

export interface HostEventQuery {
  types: string[];
  order?: "asc" | "desc";
  limit?: string;
  beforeSeq?: string;
}

export interface HostProvider {
  id: string;
  available: boolean;
  capabilities?: { permissionModes?: unknown };
}

export interface HostModelCatalog {
  modelLoadError: { code: string } | null;
  models: { model: string; isDefault: boolean; defaultReasoningEffort: string; supportedReasoningEfforts: { reasoningEffort: string }[] }[];
}

export interface HostTab { kind: string; pluginId?: string; actionId?: string }

/** Optional bb-only features; each caller skips its own step when the host has none. */
export interface HostExtras {
  sections: {
    list(): Promise<{ id: string; name: string }[]>;
    create(name: string): Promise<{ id: string; name: string }>;
  };
  tabs: {
    /** The tabs as the host gave them: `update` takes them back unchanged. */
    get(id: string): Promise<{ revision: number; tabs: HostTab[] }>;
    update(id: string, expectedRevision: number, tabs: HostTab[]): Promise<void>;
  };
  /** Files a thread: its section, visibility and title. */
  file(id: string, update: { sectionId?: string; visibility?: "hidden" | "visible"; title?: string }): Promise<void>;
  clearStorage(id: string): Promise<void>;
}

export interface HostMachine {
  id: string;
  name: string;
  status: "connected" | "disconnected";
}

/** The command lines Chief writes into prompts and alerts. Each member returns one line; no id gives the bare command for prose. */
export interface HostCommands {
  spawnHelper(o: { execution?: Partial<ModelSelection>; permissionMode?: string | null; parentNotificationsOff?: boolean; title?: string; promptFile?: string; heredoc?: boolean }): string;
  wait(id?: string, timeoutSeconds?: number): string;
  show(id?: string, json?: boolean): string;
  tell(id?: string): string;
  output(id: string): string;
  stop(id: string): string;
  archive(id: string): string;
  unarchive(id: string): string;
  retry(id: string, at: string, reason?: string): string;
  envShow(id: string): string;
  clearStorage(id: string): string;
  chief(sub: string, ...args: string[]): string;
  status(): string;
  pluginConfig(key: string, value: string): string;
  storageDir: string;
  threadIdVar: string;
  toolPrefix: string;
  hostName: string;
  cli: string;
}

export interface ChiefHost {
  threads: {
    get(id: string): Promise<HostThread>;
    list(query: HostThreadQuery): Promise<HostThreadSummary[]>;
    childSummary(id: string): Promise<HostChildSummary>;
    output(id: string): Promise<string | null>;
    queued(id: string): Promise<HostQueuedMessage[]>;
    defaults(id: string): Promise<HostThreadDefaults | null>;
    spawn(input: HostSpawnInput): Promise<HostThread>;
    send(id: string, text: string, opts: { mode: "steer-if-active" | "queue-if-active"; senderThreadId?: string }): Promise<void>;
    stop(id: string): Promise<void>;
    /** Returns every thread the host archived with it. */
    archive(id: string): Promise<{ archivedThreadIds: string[] }>;
    /** The spawn metadata, or null when this plugin did not create the thread. */
    metadata(thread: HostThread): Promise<unknown | null>;
    events(id: string, query: HostEventQuery): Promise<HostEvent[]>;
    storageDir(id: string): Promise<{ hostId: string; path: string }>;
  };
  projects: {
    get(id: string): Promise<HostProject>;
    defaults(id: string): Promise<HostProjectDefaults | null>;
    readFile(id: string, path: string): Promise<HostFile>;
  };
  environments: {
    get(id: string): Promise<HostEnvironment>;
  };
  machines: {
    primaryId(): Promise<string | null>;
    list(): Promise<HostMachine[]>;
    /** The parent of the host's thread-storage root, or null when it has none. */
    dataDir(hostId: string): Promise<string | null>;
  };
  files: {
    read(hostId: string, path: string): Promise<unknown>;
    write(hostId: string, path: string, content: string, opts: { createParents: boolean }): Promise<void>;
    move(hostId: string, from: string, to: string): Promise<void>;
    remove(hostId: string, path: string): Promise<void>;
  };
  catalog: {
    providers(hostId: string, signal: AbortSignal): Promise<HostProvider[]>;
    models(hostId: string, providerId: string | undefined, signal: AbortSignal): Promise<HostModelCatalog>;
    usageLimits(hostId: string, providerId: string, signal: AbortSignal): Promise<unknown>;
  };
  commands: HostCommands;
  extras?: HostExtras;
}
