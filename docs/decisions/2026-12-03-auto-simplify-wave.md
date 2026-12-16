# Auto Simplify pass wave on multi-wave plans

Status: active. Partly superseded by [Simplify pass per multi-wave chain, cap of 3 independent heads](2026-12-16-simplify-pass-per-chain.md).

## Context

Planners did not plan a cleanup pass. A prompt-only rule cannot guarantee one.

## Decision

- Intake appends one Simplify pass wave to each array plan with 2 or more implementation waves. It depends on the highest-numbered chain tip. Chief has no tool to skip it.
- `MAX_WAVES` caps the planner waves only. The stored list can hold one more wave.
- The pass body orders `/simplify` when the skill is listed. It restates the steps for other providers.
- The review gate finds the pass by the planner row column `plan_simplify_wave`, not by its title.
- Rejected: a planner-prompt rule (not guaranteed), a pass after the horizontal contract wave (too little code, and every block would restack), one pass per chain (cost), and a title match (a planner's own wave can carry the title).

## Consequence

- Each qualifying plan runs one more worker before its gate and Spec Writer.
- A worker with nothing to change reports ready with no commit.

## Known limits

The owner accepts these limits:

- **Nested or mixed-length fences.** Contract sections whose fences are nested or of mixed length may be altered or cut when copied into the Simplify wave. Examples: a four-backtick fence that holds a three-backtick line, or a fenced `## ...` line inside a level-2 Contracts section.
- **Plans stored before the `plan_simplify_wave` migration.** A plan stored before the migration, mid-flight at upgrade with block-local continuations and no opened gate, may pin a different repair target than main. Avoid it by upgrading with no open multi-chain plan.
