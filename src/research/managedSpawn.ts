import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { ChiefHost, HostSpawnEnvironment, HostSpawnInput, HostThread } from "../host/port";
import type { ModelSelection } from "../types";
import type { ModelRole } from "../core/roles";

type Execution = Partial<ModelSelection>;

/** What launch itself reads of a row; the server's insertThread input satisfies it. */
interface InsertBase {
  threadId: string;
  role: string;
  projectId: string;
  chiefThreadId?: string | null;
  parentThreadId?: string | null;
  title: string;
  kind?: string | null;
  planThreadId?: string | null;
  planMode?: string | null;
  replacesThreadId?: string | null;
  state?: string;
  status?: string | null;
}

/** A fresh managed worktree on the named branch, else on the project default. */
export function worktreeEnvironment(hostId: string, branch?: string | null): HostSpawnEnvironment {
  return { type: "host", hostId, workspace: { type: "managed-worktree", baseBranch: branch ? { kind: "named", name: branch } : { kind: "default" } } };
}

interface Prepared {
  execution: Execution;
  sectionId: string | undefined;
}

export interface ManagedSpawn<Input extends InsertBase> {
  /** Steps 1-3: the Chief section, the rules warm-up, then the role's model pick (cooldown-checked). */
  prepare(projectId: string, pick: { role: ModelRole; hostId: string | null }): Promise<Prepared>;
  /**
   * Steps 5-7. Chief owns every managed thread, so the row's chiefThreadId is also the spawn's parent and lifecycle
   * owner, and `role` and a designer's `kind` go into the plugin metadata. `inTransaction` runs in the insert's transaction.
   */
  launch(
    prepared: Prepared,
    spawn: {
      projectId: string; environment: HostSpawnEnvironment; baseSynced?: boolean; title: string; prompt: string;
      extra?: Pick<HostSpawnInput, "permissionMode">;
      onSpawnError?: (error: unknown) => Error;
    },
    row: Omit<Input, "threadId" | "projectId" | "parentThreadId" | "title" | "state" | "status">,
    inTransaction?: (threadId: string) => void,
  ): Promise<HostThread>;
}

/** One module owns starting a managed thread: model pick (cooldown-checked), Chief section, rules warm-up, spawn,
 * row insert, brief file — in that order. Callers pass only what differs and build their own prompt between prepare and launch. */
export function createManagedSpawn<Input extends InsertBase>(deps: {
  host: ChiefHost;
  db: ReturnType<BbPluginApi["storage"]["database"]>;
  spawnExecution: (role: ModelRole, hostId: string | null, projectId: string) => Promise<Execution>;
  ensureSection: () => Promise<string | undefined>;
  readRules: (projectId: string) => Promise<unknown>;
  lifecycleOwner: (chiefThreadId: string | null) => Promise<{ lifecycleOwnerThreadId?: string }>;
  insertThread: (input: Input) => void;
  persistBrief: (threadId: string, projectId: string, prompt: string) => Promise<void>;
  syncBranch: (projectId: string, branch: string) => Promise<void>;
}): ManagedSpawn<Input> {
  const { host, db, spawnExecution, ensureSection, readRules, lifecycleOwner, insertThread, persistBrief, syncBranch } = deps;

  async function prepare(projectId: string, pick: { role: ModelRole; hostId: string | null }) {
    const sectionId = await ensureSection();
    // Only to warm rulesCache: bb.agents.configure reads it synchronously and puts
    // the rules into every managed turn, so the spawn prompt does not repeat them.
    await readRules(projectId);
    // Last, so a failure above takes no pool slot.
    const execution = await spawnExecution(pick.role, pick.hostId, projectId);
    return { execution, sectionId };
  }

  async function launch(
    prepared: Prepared,
    { projectId, environment, baseSynced, title, prompt, extra, onSpawnError }: Parameters<ManagedSpawn<Input>["launch"]>[1],
    row: Parameters<ManagedSpawn<Input>["launch"]>[2],
    inTransaction?: (threadId: string) => void,
  ) {
    const chiefThreadId = row.chiefThreadId ?? null;
    // BB cuts a named-branch worktree from the local ref, which only Chief moves.
    if (!baseSynced && environment?.type === "host" && environment.workspace?.type === "managed-worktree" && environment.workspace.baseBranch.kind === "named") {
      await syncBranch(projectId, environment.workspace.baseBranch.name);
    }
    const spawnThread = async () => host.threads.spawn({
      projectId,
      environment,
      ...(prepared.sectionId !== undefined ? { sectionId: prepared.sectionId } : {}),
      parentThreadId: chiefThreadId ?? undefined,
      visibility: "visible",
      title,
      ...prepared.execution,
      ...extra,
      ...(await lifecycleOwner(chiefThreadId)),
      // Chief's own report alert replaces BB's completed notice; failures and needs-attention still come from BB. Set after the spreads so no caller can override it.
      parentNotifications: "stuck",
      prompt,
      metadata: { role: row.role, chiefThreadId, ...(row.kind ? { kind: row.kind } : {}), ...(row.planThreadId ? { planThreadId: row.planThreadId } : {}),
        ...(row.planMode ? { planMode: row.planMode } : {}), ...(row.replacesThreadId ? { replacesThreadId: row.replacesThreadId } : {}) },
    });
    let thread: HostThread;
    try {
      thread = await spawnThread();
    } catch (error) {
      throw onSpawnError ? onSpawnError(error) : error;
    }
    // The row exists only once the spawn resolved: a failed spawn leaves nothing behind.
    const insert = () => insertThread({
      ...row, threadId: thread.id, projectId, parentThreadId: row.chiefThreadId, title, state: "starting", status: thread.status,
    } as unknown as Input);
    if (inTransaction) db.transaction(() => { insert(); inTransaction(thread.id); })();
    else insert();
    // The brief retries in the background while a fresh environment provisions, so the spawn result is not delayed.
    void persistBrief(thread.id, projectId, prompt);
    return thread;
  }

  return { prepare, launch };
}
