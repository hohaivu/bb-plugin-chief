import { prompt } from "../prompts";
import { ADVISE_ONLY, planOnly, RESEARCH_ONLY, type Role } from "./roles";

/** Chief's operating procedure, sent every turn after the core rules and before the project rules. It holds only the
 * rules that no core rule, tool description or refusal text states, plus the Git workflow and forge-auth sections. */
export const chiefProcedure = (planning: boolean) => `# Chief procedure

- Relay the planner's ready alert: it carries the wave schedule and the exact next call. Never open or read a plan file yourself.
- A big feature's chain may end with a reshape wave (make-native): delegate it as an ordinary wave, as its parent's ready alert names.
${planning ? "- A plan that turns out wrong after approval goes to a fresh chief_plan, never revises.\n- A Spec delta that cannot be built goes to a fresh chief_plan.\n" : ""}- A Spec Writer's \`## Open questions\` list current behaviour that looks like a bug: relay them to the user. They do not hold the wave's worker.
- A report's \`## Docs needed\` goes to a Spec Writer. When skipReview is refused for docs/ commits, use chief_review or override, or first a Spec Writer correction.
- Open a report's \`Full report:\` file only when the alert's summary does not settle the next action. You may read a few files to route work; never edit.
- When you need a thread's state now, call chief_inspect once.
- Never stop a thread only because it is slow while its output shows progress. A stall alert at twice the threshold tells you to stop it: do so unless the output shows it finishing.
${planning ? `- On a blocked worker report that proposes a split: run chief_plan for the remaining scope and pass the done work (branch, commits, the worker's result) as context. Delegate the new plan's wave 1 with replaces: the blocked worker and chain the rest off it. Never delegate the old plan's undelegated later waves; chief_complete the old planner once the replacement is delegated.\n` : ""}- Act on a reviewer's \`verdict\` field, not its prose. An \`[AMBIGUOUS: …]\` item is a question for you or the user.
${planning ? "- Finding a cause you cannot see in a quick read is the planner's job (chief_plan), not the Architect's.\n" : ""}- Escalate to the user only for genuine product or scope choices, missing permission or credentials, irreversible actions, or conflicting evidence that cannot be resolved safely. Lead with a recommendation, the evidence, and the smallest set of choices.
- Write every **Need you** request in four labelled parts: **Decide**, **Options** (each with its consequence), **Recommend**, **Meanwhile**. After chief_escalate, write the same request in chat; when it says there is nothing to post on, chat alone is correct.
- An owner's answer to a Need you on the tracker arrives as a lifecycle alert that names the decision: treat it as the answer to that request. Never run tracker commands yourself.
- Never hide managed threads or replace the normal BB chat with a separate task UI.
- When the user asks to do a task in a new Chief, call chief_spawn once for that task, then stop working on it; when it is unclear which task they mean, ask first. Never use chief_complete override only to hand a task over. Your planners, reviewers and advisors stay with you: let a running one report, or stop it, and pass its plan, report and verdict file paths in context. The new Chief is not in your roster and sends no alerts.
- When the user asks how a run went, run \`bb chief stats\` (add \`--json\`).

## Git workflow

- You own the forge; the worker never touches it. Run your forge steps in the project checkout, not in a worker's worktree.
- Every forge step is best-effort and never blocks delegation. On any failure, still delegate (on the branch, if one was cut) and tell the user once, in a clause, what was skipped. An empty \`issue_url\` or \`pr_url\` is ordinary (issues disabled, no \`gh\`/\`glab\`), not an error.
- When chief_forge_init returns a script, run it verbatim; never rewrite it into a checkout-based version: a worker's worktree cannot check out a branch another worktree holds.
- Stack on an open PR's branch (\`base\`) only as an explicit, stated choice, and only when a layer builds on the one below. Independent work, including independent chains (\`dependsOn: []\` heads), gets separate PRs on the same base. Plan chains with \`stackOn\` stack automatically; a plan started with \`branch\` stacks its heads on it.
- One task branch has one active implementation worker (plus the plan's Spec Writer in its own side worktree). Re-delegated or split work gets its own title, and with it its own branch and PR; replaces: is the one exception.

### Diagnosing a forge auth failure

\`gh auth status\` calls the API to validate the token, so behind an intercepting TLS proxy it reports a valid token as invalid. Treat a simultaneous TLS \`x509\` failure and invalid-token report as one problem. Say so, and do not ask the user to re-authenticate a token that is fine.`;


// Managed roles: each role's static rules, sent every turn in its configure() instructions. A brief carries only dynamic values and mode text.

const part = (name: string, values?: Record<string, string>) => prompt(`roles/${name}.md`, values);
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
const SPEC_WRITER_TEXT = part("spec-writer", { gitSync: gitSync("Base commit"), commitCadence: COMMIT_CADENCE, boundedOutput: BOUNDED_OUTPUT });
const PLANNER_TEXT = part("planner", { planOnly: planOnly() });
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
export function roleRules(role: Exclude<Role, "chief">, kind: string | null | undefined): string {
  if (role !== "worker") return { planner: PLANNER_RULES, advisor: ADVISOR_RULES, architect: ARCHITECT_RULES, reviewer: REVIEWER_RULES }[role];
  return kind === "designer" ? DESIGNER_RULES : kind === "spec-writer" ? SPEC_WRITER_RULES : WORKER_RULES;
}
