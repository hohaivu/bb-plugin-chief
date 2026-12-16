# One fix run per independent chain branch

## Context

A plan with two unstacked chains had one review gate. Its one fix run replaced the first target, so it ran on that target's branch. Plan thr_rrpz8w8r8j showed that findings for another chain's branch could not reach a fix run there. The owner approved this change on 2026-12-16.

## Decision

- A gate with independent chains admits one fix run per chain branch that has routed code findings.
- A gate is independent when its plan has no `stackOn` wave.
- Stacked and horizontal plans, and unplanned gates, keep one fix run on the first target.
- A code finding goes to the chain whose branch its `[<branch>] ` tag names. An untagged finding goes to the first chain.

## Consequence

- Routing relies on the reviewer's `[branch]` tag. An untagged finding falls back to the first chain.
- A fix on a lower stacked branch does not reach the branches above it. Stacked chains keep one fix run.
- The gate counts one required fix run per branch that the original verdict routes code findings to. It passes only when every required run exists and is ready or complete. An advisory re-review adds no required run and starts only after that.
