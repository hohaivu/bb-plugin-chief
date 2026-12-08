import { prompt } from "../prompts";
import type { HostCommands } from "../host/port";
import { ADVISE_ONLY, planOnly, RESEARCH_ONLY, type Role } from "./roles";

/** Chief's procedure and the managed roles' static rules, built once per plugin load from the host's commands. */
export function createRoleRules(cmd: HostCommands) {
  /** Chief's operating procedure, sent every turn after the core rules and before the project rules. It holds only the
   * rules that no core rule, tool description or refusal text states, plus the Git workflow and forge-auth sections. */
  const CHIEF_PROCEDURE = prompt("chief/procedure.md", { chiefStats: cmd.chief("stats") }, cmd);

  // Managed roles: each role's static rules, sent every turn in its configure() instructions. A brief carries only dynamic values and mode text.

  const part = (name: string, values?: Record<string, string>) => prompt(`roles/${name}.md`, values, cmd);
  const gitSync = (record: string) => part("git-sync", { record });

  /** The shared parts and role texts, read once at load from src/prompts/roles/. */
  const BRIEF_SCOPE = part("brief-scope");
  const READY_CONTENT = part("ready-content");
  const READY_CONTENT_PLANNER = part("ready-content-planner");
  const NO_ASK = part("no-ask");
  const NO_PR = part("no-pr");
  const VERIFY = part("verify");
  const TESTS_WORKER = part("worker-tests");
  const NO_TESTS_DESIGNER = part("designer-no-tests");
  const FAILS = part("fails");
  const CHIEF_LOG = part("chief-log");
  const BOUNDED_OUTPUT = part("bounded-output");
  const COMMIT_CADENCE = part("commit-cadence");
  const WORKER_TEXT = part("worker", { commitCadence: COMMIT_CADENCE, gitSync: gitSync("Local sync"), boundedOutput: BOUNDED_OUTPUT });
  const SPEC_WRITER_TEXT = part("spec-writer", { chiefInspect: cmd.chief("inspect", "<id>"), gitSync: gitSync("Base commit"), commitCadence: COMMIT_CADENCE, boundedOutput: BOUNDED_OUTPUT });
  const PLANNER_TEXT = part("planner", { planOnly: planOnly() });
  const ADVISOR_TEXT = part("advisor", { adviseOnly: ADVISE_ONLY });

  const join = (...parts: string[]) => parts.join("\n");
  const CORE = (ready: string) => join(BRIEF_SCOPE, ready, NO_ASK, NO_PR);

  /** Each managed role's static rules, in its own order; built once at load. */
  const PLANNER_RULES = join("# Planner rules", "", CORE(READY_CONTENT_PLANNER), PLANNER_TEXT);
  const ADVISOR_RULES = join("# Advisor rules", "", CORE(READY_CONTENT), ADVISOR_TEXT);
  const RESEARCHER_RULES = join("# Researcher rules", "", CORE(READY_CONTENT), `- ${RESEARCH_ONLY}`);
  const REVIEWER_RULES = join("# Reviewer rules", "", CORE(READY_CONTENT), FAILS);
  // Heavy, deviations and design-mode text live in the brief sections that know their state; chief_log text only where the tool is granted.
  const WORKER_RULES = join("# Worker rules", "", CORE(READY_CONTENT), VERIFY, TESTS_WORKER, FAILS, WORKER_TEXT);
  const WORKER_RULES_PLAN = join(WORKER_RULES, CHIEF_LOG);
  const DESIGNER_RULES = join("# Designer rules", "", CORE(READY_CONTENT), VERIFY, NO_TESTS_DESIGNER, FAILS, WORKER_TEXT);
  const DESIGNER_RULES_PLAN = join(DESIGNER_RULES, CHIEF_LOG);
  const SPEC_WRITER_RULES = join("# Spec Writer rules", "", CORE(READY_CONTENT), "", SPEC_WRITER_TEXT);

  /** The static rules a managed thread gets in its instructions, by role and worker kind; an unknown (legacy) kind gets worker rules.
   * planRun (the thread is granted `chief_log`) adds the chief_log rule for a worker or designer; other roles ignore it. */
  function roleRules(role: Exclude<Role, "chief">, kind: string | null | undefined, planRun = false): string {
    if (role !== "worker") return { planner: PLANNER_RULES, advisor: ADVISOR_RULES, researcher: RESEARCHER_RULES, reviewer: REVIEWER_RULES }[role];
    if (kind === "spec-writer") return SPEC_WRITER_RULES;
    return kind === "designer" ? (planRun ? DESIGNER_RULES_PLAN : DESIGNER_RULES) : planRun ? WORKER_RULES_PLAN : WORKER_RULES;
  }
  return { roleRules, CHIEF_PROCEDURE };
}
