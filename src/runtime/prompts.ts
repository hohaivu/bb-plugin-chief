import { prompt } from "../prompts";
export const BUILT_IN_RULES = prompt("chief/built-in-rules.md");

/** The Chief tools and their CLI twins (`chief_<command>`) that refuse a Coordinator at execution time. */
export const COORDINATOR_REFUSED = new Set([
  "chief_plan", "chief_consult", "chief_delegate", "chief_forge_init", "chief_review", "chief_inspect", "chief_continue", "chief_stop",
  "chief_complete", "chief_owner_approval", "chief_skip_specs", "chief_escalate", "chief_sync", "chief_architect", "chief_epic",
]);

export const coordinatorRefusal = (what: string) => `${what} is not available to a Coordinator: it runs no planner, worker, reviewer, advisor or architect. Ask the child Chief that owns the work.`;
