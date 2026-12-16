# One advisory re-review after a green fix run

## Context

A gate reviewer asks for changes. The fix run then fixes the findings. Until now the gate never starts a second review, so the fixed code reaches the human without a review.

## Decision

- After a ready fix run on a `request_changes` review, one more `chief_review` starts one advisory re-reviewer. *Amended 2026-12-16: the re-review waits until every fix run of the gate is ready or complete.*
- The gate still passes on the green run. The re-review never starts a fix.
- A gate gets at most one re-review.
- Amended 2026-12-08: the re-review is opt-in at Chief's discretion, and no rule or alert starts it. Reason: reviewer token cost.

## Consequence

- Each gate that needed a fix may run one extra reviewer.
- A fix commit gets a review before the human, but that review never blocks the gate.
- This amends the "never starts a second review" bullet of [one review gate per plan](2026-11-18-single-review-gate.md).
