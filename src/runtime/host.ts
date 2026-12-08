import { type ModelRole, modelRoleSchema, workerKindSchema } from "../core/roles";
import { rpcContract } from "../rpcContract";
import { clip } from "../core/text";
import { commandValues, fill, prompt, template } from "../prompts";
import { spawnMetadataSchema } from "../tools/shapes";
import { BUILT_IN_RULES } from "./prompts";
import { createRoleRules } from "../core/roleRules";
import type { HostCommands } from "../host/port";
import type { Ctx } from "./context";

/** What a Coordinator is given: it supervises child Chiefs and runs no managed thread. */
const COORDINATOR_TOOLS = ["chief_roster", "chief_spawn", "chief_attach"];

/** Sent to Chief on every turn, in the order identity, tool line, roster, wait, planner, research, core rules, Chief procedure, project rules (chief.md or BUILT_IN_RULES), lessons, so an override cannot push them past the SDK's 32768-char cut (PLUGIN_DYNAMIC_INSTRUCTIONS_MAX_CHARS). The single statement of each rule; other prompts point here. */
/** Chief prompt files, read once per plugin load from the host's commands: a static block or fragment with prompt() so a stray placeholder fails, a template filled at call time with template(). */
export function chiefInstructions(cmd: HostCommands) {
  const offered = commandValues(cmd);
  const chief = (name: string, values: Record<string, string> = {}) => prompt(`chief/${name}.md`, values, cmd);
  const chiefTemplate = (name: string) => template(`chief/${name}.md`);
  const CORE_RULES = chief("core-rules");

  /** The plugin persists the planner's wave schedule and names the exact next call, so Chief relays it without reading the plan itself. */
  const PLANNER_CHIEF_INSTRUCTIONS = chief("planner");

  /** Chief-only line and cue for when to reach for chief_research. */
  const RESEARCH_LINE = chief("research-line");
  const RESEARCH_CHIEF_INSTRUCTIONS = chief("research");

  /** chief_roster's Pending block is the canonical work list; keep Chief calling it
   * at each turn start and after compaction instead of relying on memory. */
  const ROSTER_CHIEF_INSTRUCTIONS = chief("roster");

  /** Lifecycle alerts already wake Chief; polling managed threads only burns context. */
  const WAIT_CHIEF_INSTRUCTIONS = chief("wait");

  /** A Coordinator's whole rule set, in place of the Chief rules: those tell a Chief to continue and complete managed work. */
  const COORDINATOR_INSTRUCTIONS = chief("coordinator", { tellChild: cmd.tell("<child id>") });

  const IDENTITY_CHIEF = chiefTemplate("identity-chief");
  const IDENTITY_COORDINATOR = chiefTemplate("identity-coordinator");
  const COORDINATOR_SUPERVISES = chiefTemplate("coordinator-supervises");
  const MANAGED_HEADER = template("roles/header.md");
  const managedHeader = (role: string, chiefThreadId: string) => fill(MANAGED_HEADER, { role, chief: chiefThreadId }, "roles/header.md", offered);
  const identity = (coordinator: boolean, project: string) => coordinator
    ? fill(IDENTITY_COORDINATOR, { project }, "chief/identity-coordinator.md", offered)
    : fill(IDENTITY_CHIEF, { project }, "chief/identity-chief.md", offered);
  const coordinatorSupervises = (coordinator: string) => fill(COORDINATOR_SUPERVISES, { coordinator, tellCoordinator: cmd.tell(coordinator) }, "chief/coordinator-supervises.md", offered);

  /** Claude Code defers MCP tools until ToolSearch loads them; an agent that calls one first guesses its arguments and is refused. Chief and managed threads share it. */
  const TOOL_SCHEMA = chiefTemplate("tool-schema");
  const toolSchemaLine = (tools: string[]) => fill(TOOL_SCHEMA, { tools: tools.map((name) => `${cmd.toolPrefix}${name}`).join(",") }, "chief/tool-schema.md", offered);
  const { roleRules, CHIEF_PROCEDURE } = createRoleRules(cmd);
  return { CORE_RULES, PLANNER_CHIEF_INSTRUCTIONS, RESEARCH_LINE, RESEARCH_CHIEF_INSTRUCTIONS, ROSTER_CHIEF_INSTRUCTIONS, WAIT_CHIEF_INSTRUCTIONS, COORDINATOR_INSTRUCTIONS, identity, coordinatorSupervises, managedHeader, toolSchemaLine, roleRules, CHIEF_PROCEDURE };
}

export function registerHost(ctx: Ctx) {
  const { bb, db, store } = ctx;
  const {
    CORE_RULES, PLANNER_CHIEF_INSTRUCTIONS, RESEARCH_LINE, RESEARCH_CHIEF_INSTRUCTIONS, ROSTER_CHIEF_INSTRUCTIONS, WAIT_CHIEF_INSTRUCTIONS, COORDINATOR_INSTRUCTIONS, identity, coordinatorSupervises, managedHeader, toolSchemaLine,
    roleRules, CHIEF_PROCEDURE,
  } = chiefInstructions(ctx.host.commands);
  bb.agents.configure((context) => {
    const row = store.get(context.thread.id);
    if (row && ["complete", "archived", "deleted"].includes(row.state)) return { tools: [], skills: [] };
    // insertThread only runs after threads.spawn resolves, so the very first
    // configure() call for a brand-new thread can land before that row exists. The
    // role and chief seeded into pluginMetadata at spawn time cover that gap —
    // without it, a fast environment (a reused reviewer worktree wins this race far
    // more often than a freshly provisioned one) could start a thread with no tools
    // at all, including chief_report. pluginMetadata itself is writable by any API
    // client, another plugin, or the thread's own agent, so only trust it when
    // origin.pluginId proves this thread was actually created by our own spawn call
    // (seeding pluginMetadata always attributes the new thread to this plugin).
    const seeded = context.origin.pluginId === bb.pluginId
      ? spawnMetadataSchema.safeParse(context.pluginMetadata)
      : undefined;
    const role = row?.role ?? (seeded?.success ? seeded.data.role : undefined);
    if (!role) return { tools: [], skills: [] };
    const rules = ctx.state.rulesCache.get(context.project.id) ?? BUILT_IN_RULES;
    const claudeCode = context.provider.id === "claude-code";
    // The newest 10 accepted lessons, shown oldest first; proposed and retired ones reach no prompt. better-sqlite3 is synchronous, so configure stays so.
    const newestLessons = (roleClause: string) => (db.prepare(`SELECT text FROM chief_lessons WHERE project_id=? AND status='accepted' AND ${roleClause} ORDER BY at DESC, id DESC LIMIT 10`).all(context.project.id) as { text: string }[]).reverse();
    if (role === "chief") {
      const chiefLessons = newestLessons(`role='chief'`);
      const coordinator = ctx.isCoordinator(row);
      const child = ctx.isLinkedChild(row);
      const liveCoordinator = ctx.liveCoordinatorId(row);
      const tools = coordinator ? COORDINATOR_TOOLS : [
        "chief_plan", "chief_consult", "chief_spawn",
        "chief_forge_init", "chief_delegate", "chief_roster", "chief_inspect", "chief_continue", "chief_stop", "chief_review", "chief_complete", "chief_owner_approval", "chief_skip_specs", "chief_escalate", "chief_sync",
        "chief_research", "chief_epic",
        // A child Chief is already supervised: it may not upgrade itself. chief_attach is listed here too because BB applies tools only when a session is built: a Chief upgraded by chief_coordinate could not attach until a restart. Its handler refuses a non-Coordinator.
        ...(child ? [] : ["chief_coordinate", "chief_attach"]),
      ];
      return {
        tools,
        skills: [],
        instructions: [
          identity(coordinator, clip(context.project.name, 100)),
          ...(claudeCode ? [toolSchemaLine(tools)] : []),
          ...(liveCoordinator ? [coordinatorSupervises(liveCoordinator)] : []),
          "",
          // The SDK cuts instructions at 32768 chars, so the order is identity, tool line, roster, wait, planner, research, core rules, Chief procedure, then the variable project rules and lessons last. The built-in rules tell a Chief to continue and complete managed work, so a Coordinator gets only a project chief.md.
          ...(coordinator ? [COORDINATOR_INSTRUCTIONS, ...(rules === BUILT_IN_RULES ? [] : ["", rules])] : [
            ROSTER_CHIEF_INSTRUCTIONS,
            WAIT_CHIEF_INSTRUCTIONS,
            "",
            PLANNER_CHIEF_INSTRUCTIONS,
            "",
            RESEARCH_LINE,
            RESEARCH_CHIEF_INSTRUCTIONS,
            "",
            CORE_RULES,
            "",
            CHIEF_PROCEDURE,
            "",
            rules,
            // After the rules: the SDK's cut then drops lessons before rules.
            ...(chiefLessons.length ? ["", clip(["## Chief lessons (communication)", ...chiefLessons.map((lesson) => `- ${lesson.text}`)].join("\n"), 2_000)] : []),
          ]),
        ].join("\n"),
      };
    }
    const chiefThreadId = row?.chief_thread_id ?? (seeded?.success ? seeded.data.chiefThreadId ?? null : null);
    // The newest 10 lessons, shown oldest first and clipped; better-sqlite3 is synchronous, so configure stays so.
    const lessons = newestLessons(`(role IS NULL OR role='advisor')`);
    const reviewLessons = role === "reviewer" ? newestLessons(`role='reviewer'`) : [];
    // BUILT_IN_RULES are Chief's own (continue, complete, chief_review), so a managed thread
    // gets only a project's chief.md; its role rules and its brief cover the rest.
    const tools = ["chief_report", ...(role === "worker" && (row?.plan_thread_id ?? (seeded?.success ? seeded.data.planThreadId : undefined)) ? ["chief_log"] : [])];
    // A designer or spec-writer is a worker row with its kind; the row wins, seeded metadata covers the pre-insertThread race.
    const kind = row ? row.kind : seeded?.success ? seeded.data.kind : undefined;
    return {
      tools,
      skills: [],
      // Order for the SDK's 32768-char cut: header, role rules, then the variable chief.md and lessons last.
      instructions: [
        managedHeader(role, String(chiefThreadId)),
        ...(claudeCode ? [toolSchemaLine(tools)] : []),
        "",
        roleRules(role, kind, tools.includes("chief_log")),
        ...(rules === BUILT_IN_RULES ? [] : ["", rules]),
        ...(lessons.length ? ["", clip(["## Lessons from earlier review rounds", ...lessons.map((lesson) => `- ${lesson.text}`)].join("\n"), 3_000)] : []),
        ...(reviewLessons.length ? ["", clip(["## Review lessons (known false positives and checks)", ...reviewLessons.map((lesson) => `- ${lesson.text}`)].join("\n"), 3_000)] : []),
      ].join("\n"),
    };
  });

  bb.rpc.register(rpcContract, {
    status: () => ({ sectionId: ctx.storedSectionId(), threads: store.all().map(ctx.toManaged) }),
    start: ({ projectId }) => ctx.ensureChief(projectId ?? undefined),
    create: ({ projectId }) => ctx.createChief(projectId),
    // The header badge asks for one thread's role on every thread it renders on: not the roster.
    // A designer or spec-writer is a worker row; its kind names it. A legacy kind (tester) reads as worker.
    role: ({ threadId }) => {
      const row = store.get(threadId);
      const kind = workerKindSchema.safeParse(row?.kind);
      return { role: !row ? null : row.role === "worker" ? (kind.success ? kind.data : "worker" as const) : row.role };
    },
    modelConfiguration: async () => ({
      hosts: await Promise.all((await ctx.host.machines.list()).map(async (host) => {
        const connected = host.status === "connected";
        const reviewerEntries = ctx.readRoleModelPool(host.id, "reviewer");
        const selections = {
          chief: ctx.readRoleModel(host.id, "chief"),
          planner: ctx.readRoleModel(host.id, "planner"),
          worker: ctx.readRoleModel(host.id, "worker"),
          designer: ctx.readRoleModel(host.id, "designer"),
          "spec-writer": ctx.readRoleModel(host.id, "spec-writer"),
          reviewer: reviewerEntries[0]
            ? { providerId: reviewerEntries[0].providerId, model: reviewerEntries[0].model, reasoningLevel: reviewerEntries[0].reasoningLevel }
            : null,
          advisor: ctx.readRoleModel(host.id, "advisor"),
          researcher: ctx.readRoleModel(host.id, "researcher"),
          "research-helper": ctx.readRoleModel(host.id, "research-helper"),
        };
        // A connected machine can answer for its own picks, so say which ones it
        // would refuse instead of showing a model the next spawn will ignore.
        // One reader for the whole host: roles sharing a provider scan it once.
        const read = ctx.catalogReader(host.id);
        const [scan, flagged, reviewerPool] = await Promise.all([
          connected
            ? ctx.hostFallback(host.id, read)
            : { fallback: null, error: "Machine is disconnected; its model catalog is unavailable." },
          Promise.all(modelRoleSchema.options.map(async (role): Promise<ModelRole | null> => {
            if (role === "reviewer") return null;
            const selection = selections[role];
            if (!connected || !selection) return null;
            return (await ctx.usableSelection(host.id, selection, read)) ? null : role;
          })),
          Promise.all(reviewerEntries.map(async (entry) => {
            const selection = { providerId: entry.providerId, model: entry.model, reasoningLevel: entry.reasoningLevel };
            const unusable = connected ? !(await ctx.usableSelection(host.id, selection, read)) : false;
            return { ...selection, weight: entry.weight, unusable };
          })),
        ]);
        const unusable = flagged.filter((role): role is ModelRole => role !== null);
        if (reviewerPool.length > 0 && reviewerPool.every((entry) => entry.unusable)) unusable.push("reviewer");
        return {
          hostId: host.id,
          hostName: host.name,
          connected,
          ...scan,
          selections,
          unusable,
          reviewerPool,
        };
      })),
    }),
    setRoleModel: ({ hostId, role, selection }) => {
      ctx.writeRoleModel(hostId, role, selection);
      return { ok: true as const };
    },
    setReviewerPool: ({ hostId, selections }) => {
      ctx.writeRoleModelPool(hostId, "reviewer", selections);
      return { ok: true as const };
    },
  });}

