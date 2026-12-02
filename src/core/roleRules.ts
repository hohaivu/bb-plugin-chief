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
  const HEAVY = part("heavy");
  const TESTS_WORKER = part("worker-tests");
  const NO_TESTS_DESIGNER = part("designer-no-tests");
  const FAILS = part("fails");
  const DEVIATIONS = part("deviations");
  const BOUNDED_OUTPUT = part("bounded-output");
  const COMMIT_CADENCE = part("commit-cadence");
  const WORKER_TEXT = part("worker", { commitCadence: COMMIT_CADENCE, gitSync: gitSync("Local sync"), boundedOutput: BOUNDED_OUTPUT });
  const DESIGNER_TEXT = part("designer");
  const SPEC_WRITER_TEXT = part("spec-writer", { chiefInspect: cmd.chief("inspect", "<id>"), gitSync: gitSync("Base commit"), commitCadence: COMMIT_CADENCE, boundedOutput: BOUNDED_OUTPUT });
  const PLANNER_TEXT = part("planner", { planOnly: planOnly(), spawnHelper: cmd.spawnHelper({}), waitHelper: cmd.wait("<id>") });
  const ADVISOR_TEXT = part("advisor", { adviseOnly: ADVISE_ONLY });

  const join = (...parts: string[]) => parts.join("\n");
  const CORE = (ready: string) => join(BRIEF_SCOPE, ready, NO_ASK, NO_PR);

  /** Each managed role's static rules, in its own order; built once at load. */
  const PLANNER_RULES = join("# Planner rules", "", CORE(READY_CONTENT_PLANNER), PLANNER_TEXT);
  const ADVISOR_RULES = join("# Advisor rules", "", CORE(READY_CONTENT), ADVISOR_TEXT);
  const ARCHITECT_RULES = join("# Architect rules", "", CORE(READY_CONTENT), `- ${RESEARCH_ONLY}`);
  const REVIEWER_RULES = join("# Reviewer rules", "", CORE(READY_CONTENT), FAILS);
  const WORKER_RULES = join("# Worker rules", "", CORE(READY_CONTENT), VERIFY, HEAVY, TESTS_WORKER, FAILS, DEVIATIONS, WORKER_TEXT);
  const DESIGNER_RULES = join("# Designer rules", "", CORE(READY_CONTENT), VERIFY, HEAVY, NO_TESTS_DESIGNER, FAILS, DEVIATIONS, WORKER_TEXT, DESIGNER_TEXT);
  const SPEC_WRITER_RULES = join("# Spec Writer rules", "", CORE(READY_CONTENT), "", SPEC_WRITER_TEXT);

  /** The static rules a managed thread gets in its instructions, by role and worker kind; an unknown (legacy) kind gets worker rules. */
  function roleRules(role: Exclude<Role, "chief">, kind: string | null | undefined): string {
    if (role !== "worker") return { planner: PLANNER_RULES, advisor: ADVISOR_RULES, architect: ARCHITECT_RULES, reviewer: REVIEWER_RULES }[role];
    return kind === "designer" ? DESIGNER_RULES : kind === "spec-writer" ? SPEC_WRITER_RULES : WORKER_RULES;
  }
  return { roleRules, CHIEF_PROCEDURE };
}
