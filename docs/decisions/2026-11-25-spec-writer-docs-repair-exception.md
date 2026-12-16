# Spec Writer may repair docs on an unplanned gate

## Context

A gate admits one fix run, and a fix run never changes docs/. On an unplanned gate, docs findings had no repair route. Chief could only complete the targets with `override`.

## Decision

- A Spec Writer may replace a row of an unplanned gate to repair its docs findings. This is a narrow exception to the one-fix-run rule.
- The exception covers docs repair only. Any other kind replacing a ready fix run stays refused. *Amended 2026-12-16: an unplanned gate has one chain, so its docs repair row is unchanged by [one fix run per chain](2026-12-16-one-fix-run-per-chain.md).*
- A planned gate keeps its side-lane Spec Writer route. Without one, it escalates.

## Consequence

- Docs findings on an unplanned gate get a `chief_delegate` route. Chief does not need an override for them.
- The docs repair never completes a gate target. The target completes only when the gate passes.
- A busy branch holder blocks the repair. A blocked repair escalates with `chief_continue`.
- A later docs round replaces the repair tip: the newest live repair that no writer replaces.
- A complete fix run with no repair tip escalates. It is never named again.
- A gate's writers stop at the first row that a newer gate names.
