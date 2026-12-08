# Conditional text renders where its condition is known

## Context

The start text repeated rules in the static role rules and in the brief. It also sent state-specific rules to every thread of a role, such as heavy slot rules, deviations, chief_log, and the Spec Writer's fold and git-sync steps.

## Decision

- Text for one brief state renders in the brief section that marks that state.
- Text that depends only on role, kind or plan thread id renders in `configure`.
- A rule that every thread of a role must follow stays in the static role rules.
- No rule moves to a skill.

## Consequence

- Briefs carry mode text. Role rules stay static per role and plan-run flag.
- A reader finds a state rule in its brief section, not in the role rules.
