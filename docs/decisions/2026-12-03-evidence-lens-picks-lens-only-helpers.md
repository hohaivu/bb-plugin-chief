# Evidence lens picks and lens-only helpers

Status: active. Supersedes the pick triggers and helper content of [Review lens helpers replace pr-agent](2026-12-02-review-lens-helpers.md).

## Context

Four helpers read the whole diff each. 21 of 22 helper results were `request_changes`.

## Decision

- A lens pick needs a changed `file:line` inside the lens Scope. No count cap applies beyond one helper per lens.
- The reviewer keeps a lens for itself only under about 40 in-scope changed lines, and spawns its helper from about 40. A bar that only says "small" let reviewers keep nearly every lens.
- A helper brief holds only its lens, the evidence rules and the context. The evidence rules come from one fragment file.
- The reviewer keeps the gate checks and does not review a lens that a helper owns.
- Helpers keep the reviewer's model. Each first gate review records its picks.
- Rejected: spawn all four helpers by default (each reads the whole diff), copy the evidence rules into each header (they drift), or parse the subject back from the prompt (fragile).

## Consequence

- Each pick record shows later which lenses the reviewer missed.
