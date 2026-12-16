# Simplify pass per multi-wave chain, cap of 3 independent heads

Status: active.

## Context

The single pass on the highest-numbered tip could simplify a 1-wave chain while a multi-wave chain got none. Planners over-split, up to 8 heads, or never split.

## Decision

- Intake appends one Simplify pass wave to each chain with 2 or more implementation waves. Each pass depends on its chain tip.
- `checkPlan` refuses more than 3 independent chain heads. A stacked head does not count.
- The planner prompt gives a size bar for a separate chain head.

## Consequence

- Trade-off: plans with several multi-wave chains cost more. Plans of 1-wave chains cost less.
- Rejected: one pass on the longest chain, which leaves other chains unsimplified. Counting stacked heads, which breaks the horizontal shape.
- It supersedes the one-pass-per-chain cost rejection in [Auto Simplify pass wave](2026-12-03-auto-simplify-wave.md).
- These docs ship with PR #350 and need #350 merged first.
