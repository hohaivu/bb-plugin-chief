import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { modelFlags, worktreeEnvironment, type ManagedSpawn } from "../research/managedSpawn";
import type { ThreadInsert } from "../db/threadStore";
import { type ManagedRow, type ModelSelection } from "../types";
import { READ_ONLY } from "../core/roles";
import { fill, prompt, readPrompt, template } from "../prompts";

export { modelSelectionSchema, type ModelSelection } from "../types";

// shortcut: fixed helper cap; make it a setting if users ask
export const RESEARCH_MAX_HELPERS = 6;

export const researchSettingsSchema = z.object({ enabled: z.boolean() });
export type ResearchSettings = z.infer<typeof researchSettingsSchema>;
export const researchSettingsPatchSchema = z.object({ enabled: z.boolean().optional() }).strict();
/** One flat object: tool parameters must publish as a JSON Schema of type object. */
export const architectParams = z.object({
  question: z.string().trim().min(1).max(4_000).describe("The ticket: the issue text or the user's request in full. With no ticket, your question is the ticket."),
  branch: z.string().trim().min(1).max(300).optional().describe("Run the Architect in a fresh worktree on this branch instead of your checkout."),
  mode: z.enum(["epic"]).optional().describe("epic: the owner asked for an epic; the Architect writes epic.md, gets one advisor round and owner approval, then chief_epic creates the issues. Omit otherwise."),
});
type ArchitectParams = z.infer<typeof architectParams>;

/** The epic rules (src/prompts/epic-rules.md), read at call time like every prompt file; undefined when neither dist/prompts/ nor src/prompts/ has it. */
export function loadEpicRules(): string | undefined {
  return readPrompt("epic-rules.md");
}

const ARCHITECT_LINE = prompt("chief/architect-line.md");
/** Read at load so a missing file stops the plugin from loading; filled per Architect. */
const CONTRACT = template("architect/contract.md");
const DEFAULT_MODEL = prompt("architect/default-model.md");
const EPIC_MODE = template("architect/epic-mode.md");

/** The one chief_architect instruction line: Chief's, while the switch is on. */
export function architectLine(role: string, settings: ResearchSettings | null) {
  return role === "chief" && settings?.enabled ? ARCHITECT_LINE : null;
}

/** An Architect's prompt: ticket-blind helper research (stages 1-2), then its own choice of outcome: a user-approved design.md or an answer. */
export function architectBrief(input: {
  /** `helperExecution` and `helperPermissionMode` are what the helper spawn command carries: the Research helper pick, else the Architect's resolved execution. */
  chiefThreadId: string; question: string; helperExecution: Partial<ModelSelection>; helperPermissionMode?: string | null; maxResultLength: number;
  /** Epic mode: the epic-rules.md text, appended verbatim after the epic arm. */
  epicRules?: string;
}) {
  const { chiefThreadId, question, helperExecution: execution, helperPermissionMode: permissionMode, maxResultLength, epicRules } = input;
  const pinned = execution.providerId && execution.model;
  const spawn = [
    `bb thread spawn --project "$BB_PROJECT_ID" --parent-self --lifecycle-owner-thread "$BB_THREAD_ID" --environment "$BB_ENVIRONMENT_ID"`,
    ...modelFlags(execution),
    ...(permissionMode ? [`--permission-mode ${permissionMode}`] : []),
    `--title "Research helper: <part>" --prompt-file - --json <<'EOF' … EOF`,
  ].join(" ");
  // The discussion artifact: epic mode discusses epic.md, and the waiting and fallback reports name it.
  const doc = epicRules === undefined ? "design.md" : "epic.md";
  return [
    `You are the managed Architect for Chief thread ${chiefThreadId}. Report to that Chief.`,
    "", "## Ticket", "With no separate ticket, this is the ticket.", question,
    "", fill(CONTRACT, {
      maxHelpers: String(RESEARCH_MAX_HELPERS), spawn, readOnly: READ_ONLY,
      defaultModel: pinned ? "" : DEFAULT_MODEL,
      docTitle: doc === "epic.md" ? "Epic" : "Design", doc, maxResultLength: String(maxResultLength),
    }, "architect/contract.md"),
    ...(epicRules === undefined ? [] : ["", fill(EPIC_MODE, { maxResultLength: String(maxResultLength) }, "architect/epic-mode.md"), "", epicRules.trim()]),
  ].join("\n");
}

/** An Architect's next-action line for the alert and chief_roster Pending, or null for the shared fallback. */
export function architectNextLine(row: ManagedRow, planning: boolean): string | null {
  const id = row.thread_id;
  if (row.waiting_on_user === 1 && row.state === "active") {
    return `Design discussion: Architect ${id} is asking the user its questions in @thread:${id}. If you have not told the user since its last report, tell them in one line that the discussion waits on them there; then end your turn. Do not poll, nudge or stop it: it has no timeout and its stall alerts are muted.`;
  }
  if (row.waiting_on_user === 1 && row.state === "blocked") {
    return `Its questions could not be asked in its thread. Read the full round in the ${row.architect_mode === "epic" ? "epic.md" : "design.md"} named on its blocker's first line (the alert clips it), then call chief_escalate (threadId ${id}, request: that round verbatim with the recommended answers and @thread:${id}), write it under Need you, and ask the user to answer in that Architect thread; the Architect continues there. Do not answer them yourself.`;
  }
  if (row.architect_mode === "epic") {
    if (row.state === "ready") return `The user approved epic.md. Create the epic issues: chief_epic (architectThreadId: ${id}). Then give the user the epic link and complete the Architect ${id}.`;
    if (row.plan_review === "requested") return `epic.md is complete. Start its one advisor review: chief_consult (architectThreadId: ${id}).`;
    if (row.plan_review === "required") return `The advisor is reviewing Architect ${id}'s epic.md: wait for its report, then relay it with chief_continue.`;
    return null;
  }
  if (row.state !== "ready") return null;
  // nextAction is synchronous: the ready result's Design: line, not a file read, marks the Design outcome.
  if (/^Design:/m.test(row.result ?? "")) {
    return planning
      ? `The user approved the design (the Design: line above). Next: chief_plan with architectThreadId: ${id} and a one-line mission; no user plan review.`
      : "The user approved the design (the Design: line above). Delegate it: chief_delegate with the Design: path and the fact report in context.";
  }
  return `The Architect answered. Relay the answer and its recommendation to the user, then complete the Architect ${id}.`;
}

/** The server's closure values the research machinery uses. A value that changes at runtime (the settings) is passed as a function, never copied. */
export interface ResearchDeps {
  db: ReturnType<BbPluginApi["storage"]["database"]>;
  bb: BbPluginApi;
  /** The caller's managed row, recovering a spawn-seeded one. */
  managedRow: (threadId: string, callerProjectId: string) => Promise<ManagedRow | undefined>;
  terminal: (state: string) => boolean;
  isActiveChief: (caller: ManagedRow | undefined) => boolean;
  /** A live settings read, never the cache. */
  researchSettings: () => Promise<ResearchSettings>;
  environmentHostId: (environmentId: string) => Promise<string | null | undefined>;
  discover: <T>(run: (signal: AbortSignal) => Promise<T>, label: string) => Promise<T>;
  /** The shared start-up recipe (section, rules, model pick with cooldown check, spawn, row, brief). */
  managedSpawn: ManagedSpawn<ThreadInsert>;
  /** The explicit Research helper pick, cooldown-checked (empty: BB's default when the stored pick is unusable); null when none is stored, so the helpers inherit the Architect's execution. */
  helperExecution: (hostId: string | null, projectId: string) => Promise<Partial<ModelSelection> | null>;
  /** The machine a project's threads run on, and the host a fresh worktree is created on when Chief's own environment names none. */
  projectHost: (projectId: string) => Promise<string>;
  projectHostId: (projectId: string) => Promise<string | null | undefined>;
  /** Fast-forwards Chief's checkout before an Architect reads it; the warning line when it did not. Never throws. */
  freshenCheckout: (chief: ManagedRow) => Promise<string | null>;
  clip: (value: string, limit?: number) => string;
  maxResultLength: number;
}

/** One module owns the chief_architect machinery: who may call it and the Architect thread it starts. */
export function createArchitect(deps: ResearchDeps) {
  const {
    db, bb, managedRow, terminal, isActiveChief, researchSettings, environmentHostId, discover, managedSpawn, helperExecution: pickHelperExecution,
    freshenCheckout, projectHost, projectHostId, clip, maxResultLength,
  } = deps;

  /** What a chief_architect call ended as, mutated by research()'s paths and written once to chief_research_calls. */
  type ResearchCall = { role: string | null; outcome: "spawned" | "error" };

  /** Only an active registered Chief may call. Throws the reason otherwise. */
  async function architectCaller(threadId: string, projectId: string, call: ResearchCall) {
    // Unmanaged threads (helper threads included) have no row, which also stops recursion.
    const row = await managedRow(threadId, projectId);
    // The managed role is recorded as soon as it is known, so a rejected call is still attributed to it.
    if (row) call.role = row.role;
    if (!row || terminal(row.state) || row.role !== "chief") {
      throw new Error("chief_architect is available only to an active Chief. A planner splits a broad scan across read-only helper threads (your planner rules).");
    }
    if (!isActiveChief(row)) throw new Error("chief_architect requires an active registered Chief thread.");
    if (!(await researchSettings()).enabled) {
      throw new Error("chief_architect is off: turn on the Architect switch in Chief's plugin settings.");
    }
    return row;
  }

  /** Why the run cannot start (the provider is not installed), or null. A signed-out status or a full usage window only warns: account-pool proxied hosts report it while pooled threads work. */
  async function researchPreflight(hostId: string, providerId: string) {
    // ponytail: fails open (missing key, error, throw, timeout) because not every provider reports usage.
    const res = await discover(async (signal) => bb.sdk.system.usageLimits({ hostId, providerId, signal }), "Usage check").catch(() => null);
    const usage = (res as Record<string, any> | null)?.[providerId];
    if (usage?.status === "not_installed") return `${providerId} is ${usage.status}`;
    if (usage?.status === "unauthenticated" || usage?.status === "expired") bb.log.warn(`Architect provider ${providerId} reports ${usage.status}; starting anyway (a pooled or proxied host can still serve it).`);
    // A full window describes one account: the owner may have switched the default account since, so it only warns.
    const full = usage?.status === "ok" ? usage.windows?.find((w: { usedPercent: number }) => w.usedPercent >= 100) : null;
    if (full) bb.log.warn(`Architect provider ${providerId} reports its ${full.label} window at ${full.usedPercent}%${full.resetsAt ? `, resets ${full.resetsAt}` : ""}; starting anyway (the account may have changed).`);
    return null;
  }

  /** The project's default provider, or undefined when BB reports none. */
  async function projectDefaultProvider(projectId: string) {
    return (await bb.sdk.projects.defaultExecutionOptions({ projectId }).catch(() => null))?.providerId;
  }

  /** Whether the provider explicitly declares the permission mode. Fails closed: an unresolved host or provider, failed discovery or an undeclared capability omits the mode. */
  async function providerOffersMode(hostId: string | null, providerId: string | undefined, mode: string) {
    if (!hostId || !providerId) return false;
    const providers = await discover(async (signal) => bb.sdk.providers.list({ hostId, signal }), "Provider discovery").catch(() => null);
    const modes = providers?.find((provider) => provider.id === providerId)?.capabilities?.permissionModes as string[] | undefined;
    return !!modes?.includes(mode);
  }

  async function architect(params: ArchitectParams, context: { threadId: string; projectId: string }) {
    const startedAt = Date.now();
    // Every exit, caller check and settings read included, thrown or returned, leaves exactly one chief_research_calls row.
    const call: ResearchCall = { role: null, outcome: "error" };
    try {
      const chief = await architectCaller(context.threadId, context.projectId, call);
      const started = await startArchitect(params, chief);
      call.outcome = "spawned";
      return `Started Architect thread ${started.threadId} (${started.title}). It answers in ${params.branch ? `a fresh worktree on branch ${params.branch}` : "your checkout"} and reports through chief_report; the report arrives as a lifecycle alert. Do not poll: end your turn. Any discussion with the user happens in its own thread; its alert tells you when it waits on the user.${started.warning ? `\n${started.warning}` : ""}`;
    } finally {
      try {
        db.prepare(`INSERT INTO chief_research_calls (caller_thread_id, role, mode, run_id, outcome, started_at, ended_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
          .run(context.threadId, call.role, params.mode ?? null, null, call.outcome, startedAt, Date.now());
      } catch (error) {
        bb.log.warn(`Could not record chief_architect call: ${String(error)}`);
      }
    }
  }

  /**
   * Chief's chief_architect: the Architect runs in a thread on Chief's own checkout. Everything that can
   * be refused (cooldown, quota, no shareable checkout) is refused here, before a thread exists.
   */
  async function startArchitect(params: ArchitectParams, chief: ManagedRow) {
    const epicRules = params.mode === "epic" ? loadEpicRules() : undefined;
    if (params.mode === "epic" && epicRules === undefined) {
      throw new Error("chief_architect did not start: epic mode needs the plugin's epic rules file epic-rules.md (dist/prompts/epic-rules.md or src/prompts/epic-rules.md), which is missing. Reinstall or rebuild the plugin.");
    }
    const live = await bb.sdk.threads.get({ threadId: chief.thread_id }).catch(() => null);
    const environmentId = live?.environmentId ?? null;
    const chiefMode = (await bb.sdk.threads.defaultExecutionOptions({ threadId: chief.thread_id }).catch(() => null))?.permissionMode ?? null;
    const hostId = (environmentId ? await environmentHostId(environmentId) : null) ?? (await projectHostId(chief.project_id)) ?? null;
    // The shared role path: the Architect pick if usable, else BB's default; throws while the target cools down.
    const managed = await managedSpawn.prepare(chief.project_id, { role: "architect", hostId });
    const { providerId } = managed.execution;
    // No explicit helper pick: the helpers run on exactly what the Architect resolved, with no second catalog lookup.
    const helperExecution = (await pickHelperExecution(hostId, chief.project_id)) ?? managed.execution;
    const offersMode = async (provider: string | undefined) => chiefMode && await providerOffersMode(hostId, provider ?? await projectDefaultProvider(chief.project_id), chiefMode) ? chiefMode : null;
    const permissionMode = await offersMode(providerId);
    const helperPermissionMode = helperExecution.providerId === providerId ? permissionMode : await offersMode(helperExecution.providerId);
    // A helper pick on another provider needs its own check.
    const blocked = hostId ? (providerId && await researchPreflight(hostId, providerId)) || (helperExecution.providerId && helperExecution.providerId !== providerId && await researchPreflight(hostId, helperExecution.providerId)) || null : null;
    if (blocked) throw new Error(`chief_architect did not start: ${blocked}. Pick another Architect or research helper model in Chief settings.`);
    const { branch } = params;
    // The Architect reads Chief's working tree, so it must reuse Chief's environment: no fresh worktree fallback.
    // With a branch it reads its own worktree on that branch instead.
    if (!branch && !environmentId) {
      throw new Error("chief_architect did not start: Chief's checkout cannot be shared with an Architect thread (this thread has no reusable environment).");
    }
    const title = `${epicRules !== undefined ? "Epic" : "Architect"} · ${clip(params.question, 60)}`;
    const prompt = architectBrief({ chiefThreadId: chief.thread_id, question: params.question, helperExecution, helperPermissionMode, maxResultLength, epicRules });
    // After every refusal above: a refused call leaves Chief's checkout as it was.
    const warning = branch ? undefined : await freshenCheckout(chief);
    const thread = await managedSpawn.launch(managed, {
      projectId: chief.project_id,
      environment: branch
        ? worktreeEnvironment(hostId ?? await projectHost(chief.project_id), branch)
        : { type: "reuse", environmentId: environmentId! },
      title, prompt,
      extra: permissionMode ? { permissionMode } : {},
      onSpawnError: (error) => new Error(branch
        ? `chief_architect did not start: BB could not run an Architect thread in a fresh worktree on branch ${branch} (${clip(error instanceof Error ? error.message : String(error), 200)}).`
        : `chief_architect did not start: BB could not run an Architect thread in Chief's checkout (${clip(error instanceof Error ? error.message : String(error), 200)}). Nothing was started in a fresh worktree.`),
    }, { role: "architect", chiefThreadId: chief.thread_id, brief: prompt, architectMode: params.mode ?? null, ...(branch ? { branch } : {}) });
    return { threadId: thread.id, title, warning };
  }

  return { architect };
}
