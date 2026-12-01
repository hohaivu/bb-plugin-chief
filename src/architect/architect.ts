import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { worktreeEnvironment, type ManagedSpawn } from "../research/managedSpawn";
import type { ThreadInsert } from "../db/threadStore";
import { type ManagedRow, type ModelSelection } from "../types";
import { READ_ONLY } from "../core/roles";
import { readFileSync } from "node:fs";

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

/** The epic rules (src/architect/epic-rules.md), read at call time: next to the bundle (dist/epic-rules.md, or src/architect/ in a source run), else the source file beside a dist bundle; undefined when neither exists. */
export function loadEpicRules(): string | undefined {
  for (const path of ["./epic-rules.md", "../src/architect/epic-rules.md"]) {
    try { return readFileSync(new URL(path, import.meta.url), "utf8"); } catch { /* try the next path */ }
  }
  return undefined;
}

/** The one chief_architect instruction line: Chief's, while the switch is on. */
export function architectLine(role: string, settings: ResearchSettings | null) {
  return role === "chief" && settings?.enabled ? "Use chief_architect for read-only research and design by an Architect thread." : null;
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
    ...(pinned ? [`--provider ${execution.providerId} --model ${execution.model}${execution.reasoningLevel ? ` --reasoning-level ${execution.reasoningLevel}` : ""}`] : []),
    ...(permissionMode ? [`--permission-mode ${permissionMode}`] : []),
    `--title "Research helper: <part>" --prompt-file - --json <<'EOF' … EOF`,
  ].join(" ");
  const design_md = "`$BB_THREAD_STORAGE/design.md`";
  // The discussion artifact: epic mode discusses epic.md, and the waiting and fallback reports name it.
  const doc = epicRules === undefined ? "design.md" : "epic.md";
  const waiting = `chief_report state \`active\`, \`waitingOnUser: true\`, result \`Design discussion: waiting on the user. ${doc === "epic.md" ? "Epic" : "Design"}: <absolute ${doc} path>\``;
  return [
    `You are the managed Architect for Chief thread ${chiefThreadId}. Report to that Chief.`,
    "", "## Ticket", "With no separate ticket, this is the ticket.", question,
    "", "## Working contract",
    "- Stage 1, Context: read the ticket, then write neutral research questions about how the code works today (for example \"how do endpoints work\", \"trace the flow for X\", \"find the workers that handle Y\"). A question never names the goal or the proposed change and never uses should, fix, add or better. Do not show the questions to the user.",
    `- Stage 2, Research: group the questions into vertical slices and spawn one helper per slice, at least 1 and at most ${RESEARCH_MAX_HELPERS}. Do not answer the questions yourself before the helpers report.`,
    `- Spawn a helper with: ${spawn}`,
    ...(pinned ? [] : ["- Helpers run on BB's default model for this project: pass no --provider or --model."]),
    "- The helper id is `.id` of the output.",
    `- Each helper prompt contains only: the read-only rule (${READ_ONLY}; run no command that changes tracked files or git state; you share the caller's checkout), its questions, the fact format (per question, facts each with file:line evidence, then \`## Unconfirmed\`), \`Report facts only: no advice, no recommendations, no opinion on what should change.\`, and \`Do not spawn threads. Your final message is your answer.\` It never contains the ticket, its title, the goal or words from the ticket's proposed change.`,
    "- Wait for each helper with `bb thread wait <id> --status idle --timeout 540s` as a foreground call (tool timeout 570000 ms). Read its answer with `bb thread output <id>`. A helper that failed or is still not idle after a second wait: `bb thread stop <id>`, and list it as a failure. Never poll with sleep loops.",
    "- While a helper runs, run no git command that changes this checkout (fetch, checkout, reset).",
    "- Merge the answers into the fact report: `## Facts` (question, then its facts with file:line) and `## Unconfirmed`. Check each kept fact against the code, and drop or move to Unconfirmed any fact whose evidence does not hold. Name each failed or stopped helper, and say the report is partial when a question has no answer. Below the facts and Unconfirmed, add `## Recommendation`: your own recommendation, kept apart from the facts.",
    "- Before you report, stop any helper still running.",
    "- Outcome: decide yourself whether the ticket needs an approved Design (a feature or multi-file change Chief will plan) or only an Answer (a question, an evidence check). Design: run stage 3 below. Answer: skip stage 3 and report ready with the answer.",
    "- You may ask the user questions while you work, through AskUserQuestion or the blocked fallback below, with the same waiting reports.",
    `- Stage 3, Design: write ${design_md} (about 200 lines, at most 40,000 characters; rewrite it in place, never version it) with \`## Current state\`, \`## Desired end state\`, \`## Patterns to follow\` (file:line; name any competing pattern and why you picked one), \`## Resolved decisions\`, \`## Open questions\` (numbered Q1…, each with options and your recommended answer). Load the bb-global-skills:asd-ste100 skill and write design.md in its STE-flavored mode: sentences of 25 words or fewer, active voice, simple tenses, no semicolons, and Open questions in plain words, each with a recommended option. Before you ask the user any question, run that skill's scripts/ste-lint.py on design.md and fix what it flags. Post its absolute path as a Markdown link in your thread.`,
    `- Waiting: right before your first AskUserQuestion call of the discussion, call ${waiting}. Report this again only after you left waiting (after a rejection restart or a blocked fallback), never per round.`,
    "- Rounds: ask the open questions with AskUserQuestion, at most 4 questions per call, 2-4 options each; split a bigger round into sequential calls; number across the round (Q1, Q2…); put the recommended option first with a label ending ` (Recommended)`. After each round rewrite design.md in place (answers into Resolved decisions, new questions added).",
    "- Rejection: if the user rejects the whole direction, first call chief_report state `active` (no waitingOnUser) with result `Research restarted: the user rejected the design direction.`, then go back to stage 1 in this thread (new neutral questions, fresh helpers); report waiting again when the new design.md is ready.",
    `- Exit: stage 3 ends only on the user's explicit approval: the last call asks for approval and an approve option is the only exit. Then report with chief_report state ready: \`result\` within ${maxResultLength} characters, lines \`Helpers: <n>\`, \`Design: <absolute design.md path>\`, then the fact report (Unconfirmed included); \`summary\` at most 800 characters.`,
    "- Fallback: when AskUserQuestion is not offered, or a call returns an error, a timeout or a dismissal, never proceed on your own judgment and never take silence as approval. Write the full round into " + doc + " `## Open questions` (numbered, options, recommended answer), then report `blocked` with `waitingOnUser: true`: blocker `Design questions (round <n>): <absolute " + doc + " path>` then at most a 300-character preview of the questions, recommendation `Recommended answers: <absolute " + doc + " path> ## Open questions` (never the full round: " + doc + " holds it); end your turn. The user answers in this thread; continue the same round from that answer (approval included). When you next ask through AskUserQuestion, report the waiting `active` report again.",
    "- When nothing usable came back from research, report blocked with the cause as blocker and your recommended next step as recommendation.",
    "- Ask the user only questions about this ticket, through AskUserQuestion or the blocked fallback above.",
    `- Answer outcome: report with chief_report state ready: \`result\` is the full report within ${maxResultLength} characters, \`summary\` at most 800 characters, and the first line of result says \`Helpers: <n>\`, then the answer, the fact report and your recommendation; no \`Design:\` line. The answer goes to Chief only.`,
    ...(epicRules === undefined ? [] : [
      "", "## Epic mode",
      "This ticket is an epic. Epic mode replaces stage 3 and the Answer outcome; stages 1 and 2, the waiting reports, the rounds, the rejection restart and the fallback still apply, with epic.md in place of design.md.",
      "- Stage 3, Epic: write `$BB_THREAD_STORAGE/epic.md` by the epic rules below. Post its absolute path as a Markdown link in your thread.",
      "- Review: when epic.md is complete, call chief_report state `active` with `epicReview: true` and result `Epic ready for review: <absolute epic.md path>`, then end your turn. Chief runs one advisor review and relays its report to you. Fix what holds in epic.md, then ask the user to approve it.",
      `- Exit: only on the user's explicit approval of epic.md, report chief_report state ready: \`result\` within ${maxResultLength} characters, lines \`Helpers: <n>\`, \`Epic: <absolute epic.md path>\`, then the fact report. Chief then creates the GitHub issues.`,
      "", epicRules.trim(),
    ]),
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
      throw new Error("chief_architect did not start: epic mode needs the plugin's epic rules file epic-rules.md (dist/epic-rules.md or src/architect/epic-rules.md), which is missing. Reinstall or rebuild the plugin.");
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
