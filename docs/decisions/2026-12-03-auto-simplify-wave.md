# Auto Simplify pass wave on multi-wave plans

Status: active.

## Context

Planners did not plan a cleanup pass. A prompt-only rule cannot guarantee one.

## Decision

- Intake appends one Simplify pass wave to each array plan with 2 or more implementation waves. It depends on the highest-numbered chain tip.
- Chief has no tool to skip the pass.
- `MAX_WAVES` caps the planner waves only. The stored list can hold one more wave.
- The pass body orders `/simplify` when the skill is listed. It restates the steps for other providers.
- Rejected: a planner-prompt rule (not guaranteed), a pass after the horizontal contract wave (too little code, and every block would restack), and one pass per chain (cost).

## Consequence

- Each qualifying plan runs one more worker before its gate and Spec Writer.
- A worker with nothing to change reports ready with no commit.
