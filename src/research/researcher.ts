import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { worktreeEnvironment, type ManagedSpawn } from "./managedSpawn";
import { isLiteralBranchName } from "../forge/checkoutSync";
import type { ChiefHost, HostCommands, HostSpawnEnvironment, HostThread, PermissionMode } from "../host/port";
import type { ThreadInsert } from "../db/threadStore";
import { type ManagedRow, type ModelSelection } from "../types";
import { READ_ONLY } from "../core/roles";
import { commandValues, fill, prompt, template } from "../prompts";

export { modelSelectionSchema, type ModelSelection } from "../types";

// shortcut: fixed helper cap; make it a setting if users ask
export const RESEARCH_MAX_HELPERS = 6;

/** One flat object: tool parameters must publish as a JSON Schema of type object. */
export const researchParams = z.object({
  question: z.string().trim().min(1).max(4_000).describe("The ticket: the issue text or the user's request in full. With no ticket, your question is the ticket."),
  branch: z.string().trim().min(1).max(300)
    .refine(isLiteralBranchName, "Must be a literal Git branch name (no wildcards, refspecs, whitespace, or leading '-').")
    .optional()
    .describe("Base branch to cut the Researcher's fresh worktree from (latest origin/<branch>); omit for the default branch."),
});
type ResearchParams = z.infer<typeof researchParams>;

/** Read at load so a missing file stops the plugin from loading; filled per Researcher. */
const STAGES = template("research/stages.md");
const CONTRACT = template("researcher/contract.md");
const DEFAULT_MODEL = template("researcher/default-model.md");

/** A Researcher's prompt: ticket-blind helper research (stages 1-2), then an answer to Chief. */
export function researcherBrief(input: {
  /** `helperExecution` and `helperPermissionMode` are what the helper spawn command carries: the Research helper pick, else the Researcher's resolved execution. */
  chiefThreadId: string; question: string; helperExecution: Partial<ModelSelection>; helperPermissionMode?: string | null; maxResultLength: number;
  commands: HostCommands;
}) {
  const { chiefThreadId, question, helperExecution: execution, helperPermissionMode: permissionMode, maxResultLength, commands } = input;
  const offered = commandValues(commands);
  return [
    `You are the managed Researcher for Chief thread ${chiefThreadId}. Report to that Chief.`,
    "", "## Ticket", "With no separate ticket, this is the ticket.", question,
    "", "## Working contract", researchStages(commands, execution, permissionMode),
    fill(CONTRACT, { maxResultLength: String(maxResultLength) }, "researcher/contract.md", offered),
  ].join("\n");
}

/** Research stages 1-2 (src/prompts/research/stages.md), shared by the Researcher and a fresh planner. */
export function researchStages(commands: HostCommands, execution: Partial<ModelSelection>, permissionMode?: string | null) {
  const offered = commandValues(commands);
  return fill(STAGES, {
    maxHelpers: String(RESEARCH_MAX_HELPERS), readOnly: READ_ONLY,
    spawn: commands.spawnHelper({ execution, permissionMode, title: "Research helper: <part>", heredoc: true }),
    defaultModel: execution.providerId && execution.model ? "" : fill(DEFAULT_MODEL, {}, "researcher/default-model.md", offered),
    waitHelper: commands.wait("<id>", 540), outputHelper: commands.output("<id>"), stopHelper: commands.stop("<id>"),
  }, "research/stages.md", offered);
}

/** A Researcher's next-action line for the alert and chief_roster Pending, or null for the shared fallback. */
export function researcherNextLine(row: ManagedRow): string | null {
  if (row.state !== "ready") return null;
  return `The Researcher answered. Relay the answer and its recommendation to the user, then complete the Researcher ${row.thread_id}.`;
}
/** The server's closure values the research machinery uses. A value that changes at runtime (the settings) is passed as a function, never copied. */
export interface ResearchDeps {
  db: ReturnType<BbPluginApi["storage"]["database"]>;
  log: Pick<BbPluginApi["log"], "warn">;
  host: ChiefHost;
  /** The caller's managed row, recovering a spawn-seeded one. */
  managedRow: (threadId: string, callerProjectId: string) => Promise<ManagedRow | undefined>;
  terminal: (state: string) => boolean;
  isActiveChief: (caller: ManagedRow | undefined) => boolean;
  environmentHostId: (environmentId: string) => Promise<string | null | undefined>;
  discover: <T>(run: (signal: AbortSignal) => Promise<T>, label: string) => Promise<T>;
  /** The shared start-up recipe (section, rules, model pick with cooldown check, spawn, row, brief). */
  managedSpawn: ManagedSpawn<ThreadInsert>;
  /** The Researcher's and its helpers' spawn modes from one read of Chief's mode (src/runtime/delegation.ts launchModes). */
  launchModes: (chiefThreadId: string, hostId: string | null, projectId: string, execution: Partial<ModelSelection>) =>
    Promise<{ permissionMode: PermissionMode | null; helperExecution: Partial<ModelSelection>; helperPermissionMode: PermissionMode | null }>;
  /** The machine a project's threads run on, and the host a fresh worktree is created on when Chief's own environment names none. */
  projectHost: (projectId: string) => Promise<string>;
  projectHostId: (projectId: string) => Promise<string | null | undefined>;
  /** Prepares `chief-research/<base>` on `hostId` at a freshly fetched `origin/<base>`, or returns a warning on fallback. Never throws. */
  researchBase: (projectId: string, base: string, hostId: string) => Promise<{ name: string; sha: string; warning?: string } | { warning: string }>;
  /** Publishes the command guard and marks the Researcher thread read-only (src/runtime/artifacts.ts guardReadOnly). Never throws. */
  guardReadOnly: (hostId: string, thread: HostThread, spawned: HostSpawnEnvironment) => Promise<void>;
  clip: (value: string, limit?: number) => string;
  maxResultLength: number;
}

/** One module owns the chief_research machinery: who may call it and the Researcher thread it starts. */
export function createResearcher(deps: ResearchDeps) {
  const {
    db, log, host, managedRow, terminal, isActiveChief, environmentHostId, discover, managedSpawn, launchModes,
    researchBase, guardReadOnly, projectHost, projectHostId, clip, maxResultLength,
  } = deps;

  /** What a chief_research call ended as, mutated by research()'s paths and written once to chief_research_calls. */
  type ResearchCall = { role: string | null; outcome: "spawned" | "error" };

  /** Only an active registered Chief may call. Throws the reason otherwise. */
  async function researchCaller(threadId: string, projectId: string, call: ResearchCall) {
    // Unmanaged threads (helper threads included) have no row, which also stops recursion.
    const row = await managedRow(threadId, projectId);
    // The managed role is recorded as soon as it is known, so a rejected call is still attributed to it.
    if (row) call.role = row.role;
    if (!row || terminal(row.state) || row.role !== "chief") {
      throw new Error("chief_research is available only to an active Chief. A planner splits a broad scan across read-only helper threads (your planner rules).");
    }
    if (!isActiveChief(row)) throw new Error("chief_research requires an active registered Chief thread.");
    return row;
  }

  /** Why the run cannot start (the provider is not installed), or null. A signed-out status or a full usage window only warns: account-pool proxied hosts report it while pooled threads work. */
  async function researchPreflight(hostId: string, providerId: string) {
    // ponytail: fails open (missing key, error, throw, timeout) because not every provider reports usage.
    const res = await discover(async (signal) => host.catalog.usageLimits(hostId, providerId, signal), "Usage check").catch(() => null);
    const usage = (res as Record<string, any> | null)?.[providerId];
    if (usage?.status === "not_installed") return `${providerId} is ${usage.status}`;
    if (usage?.status === "unauthenticated" || usage?.status === "expired") log.warn(`Researcher provider ${providerId} reports ${usage.status}; starting anyway (a pooled or proxied host can still serve it).`);
    // A full window describes one account: the owner may have switched the default account since, so it only warns.
    const full = usage?.status === "ok" ? usage.windows?.find((w: { usedPercent: number }) => w.usedPercent >= 100) : null;
    if (full) log.warn(`Researcher provider ${providerId} reports its ${full.label} window at ${full.usedPercent}%${full.resetsAt ? `, resets ${full.resetsAt}` : ""}; starting anyway (the account may have changed).`);
    return null;
  }

  async function research(params: ResearchParams, context: { threadId: string; projectId: string }) {
    const startedAt = Date.now();
    // Every exit, caller check and settings read included, thrown or returned, leaves exactly one chief_research_calls row.
    const call: ResearchCall = { role: null, outcome: "error" };
    try {
      const chief = await researchCaller(context.threadId, context.projectId, call);
      const started = await startResearcher(params, chief);
      call.outcome = "spawned";
      const where = started.sha && started.base
        ? `in a fresh worktree from origin/${started.base} at ${started.sha.slice(0, 12)}`
        : params.branch
          ? `in a fresh worktree on branch ${params.branch}`
          : "in a fresh worktree from BB's default base";
      return `Started Researcher thread ${started.threadId} (${started.title}). It answers ${where} and reports through chief_report; the report arrives as a lifecycle alert. Do not poll: end your turn.${started.warning ? `\n${started.warning}` : ""}`;
    } finally {
      try {
        db.prepare(`INSERT INTO chief_research_calls (caller_thread_id, role, mode, run_id, outcome, started_at, ended_at) VALUES (?, ?, NULL, ?, ?, ?, ?)`)
          .run(context.threadId, call.role, null, call.outcome, startedAt, Date.now());
      } catch (error) {
        log.warn(`Could not record chief_research call: ${String(error)}`);
      }
    }
  }

  /**
   * Chief's chief_research: every run starts the Researcher in a fresh managed worktree cut from a just-fetched
   * `origin/<base>` (`params.branch`, else Chief's environment default branch). Everything that can be refused
   * (cooldown, provider not installed) is refused before any base prep or git runs.
   */
  async function startResearcher(params: ResearchParams, chief: ManagedRow) {
    if (params.branch !== undefined && !isLiteralBranchName(params.branch)) {
      throw new Error(`chief_research did not start: invalid branch name "${clip(params.branch.replace(/\s+/g, " "), 80)}". Pass a literal Git branch name.`);
    }
    const live = await host.threads.get(chief.thread_id).catch(() => null);
    const environmentId = live?.environmentId ?? null;
    const hostId = (environmentId ? await environmentHostId(environmentId) : null) ?? (await projectHostId(chief.project_id)) ?? null;
    // The shared role path: the Researcher pick if usable, else BB's default; throws while the target cools down.
    const managed = await managedSpawn.prepare(chief.project_id, { role: "researcher", hostId });
    const { providerId } = managed.execution;
    const { permissionMode, helperExecution, helperPermissionMode } = await launchModes(chief.thread_id, hostId, chief.project_id, managed.execution);
    // A helper pick on another provider needs its own check.
    const blocked = hostId ? (providerId && await researchPreflight(hostId, providerId)) || (helperExecution.providerId && helperExecution.providerId !== providerId && await researchPreflight(hostId, helperExecution.providerId)) || null : null;
    if (blocked) throw new Error(`chief_research did not start: ${blocked}. Pick another Researcher or research helper model in Chief settings.`);
    const { branch } = params;
    const base = branch ?? (environmentId ? (await host.environments.get(environmentId).catch(() => null))?.defaultBranch?.trim() || undefined : undefined);
    const worktreeHostId = hostId ?? await projectHost(chief.project_id);
    const title = `Research · ${clip(params.question, 60)}`;
    const prompt = researcherBrief({ chiefThreadId: chief.thread_id, question: params.question, helperExecution, helperPermissionMode, maxResultLength, commands: host.commands });
    // After every refusal above: a refused call runs no git and creates no research ref.
    let environment: HostSpawnEnvironment;
    let baseSynced = false;
    let rowBranch: string | undefined;
    let sha: string | undefined;
    let warning: string | undefined;
    if (base) {
      const prepared = await researchBase(chief.project_id, base, worktreeHostId);
      if ("name" in prepared) {
        environment = worktreeEnvironment(worktreeHostId, prepared.name);
        baseSynced = true;
        rowBranch = base;
        sha = prepared.sha;
        warning = prepared.warning;
      } else {
        environment = worktreeEnvironment(worktreeHostId, branch);
        rowBranch = branch ?? base;
        warning = prepared.warning;
      }
    } else {
      environment = worktreeEnvironment(worktreeHostId);
      warning = "Default branch unknown; BB cut the Researcher's worktree from its default base.";
    }
    const thread = await managedSpawn.launch(managed, {
      projectId: chief.project_id,
      environment,
      baseSynced,
      title, prompt,
      extra: permissionMode ? { permissionMode } : {},
      onSpawnError: (error) => new Error(`chief_research did not start: BB could not run a Researcher thread in a fresh worktree on ${base ?? "the default base"} (${clip(error instanceof Error ? error.message : String(error), 200)}).`),
    }, { role: "researcher", chiefThreadId: chief.thread_id, brief: prompt, ...(rowBranch ? { branch: rowBranch } : {}) });
    if (hostId) await guardReadOnly(hostId, thread, environment);
    return { threadId: thread.id, title, warning, base, sha };
  }

  return { research };
}
