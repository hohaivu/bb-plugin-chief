# Review lens helpers replace pr-agent

## Context

pr-agent gave no definitive result in 98 reviews from 2026-11-26 on. Most reviews already cost two threads.

## Decision

- The gate reviewer picks 0 to 4 lens helpers. A lens is one review area: UX, Code Simplicity, Edge Cases or Security.
- Each lens rules file is plain Markdown in `src/prompts/lenses/`, not a SKILL.md. Reason: [Role rules live in instructions](2026-11-19-role-rules-in-instructions.md).
- A helper uses the reviewer's model pick.
- The reviewer uses valid helper findings as given. It does not re-check them in the code.
- pr-agent, the `reviewEngine` setting and the `prAgentDir` setting are removed.

## Consequence

- A wrong helper finding can block the gate. The worker then needs a fix round.
- A review can cost up to five threads: the reviewer and four helpers. No per-role cost data exists to measure this.
- Helpers are read-only by prompt text only. They share one checkout with the reviewer, and no code guard enforces read-only.
- Supersedes [Translate pr-agent output without re-verification](2026-11-06-pr-agent-no-reverify.md). Superseded in part by [Evidence lens picks and lens-only helpers](2026-12-03-evidence-lens-picks-lens-only-helpers.md).
