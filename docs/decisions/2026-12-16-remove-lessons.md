# Remove lessons and self-improvement tables

## Context

Chief stored reviewer and advisor lessons in SQLite (`chief_lessons`). Chief accepted or retired them with `bb chief lesson`, and accepted lessons reached prompts. The owner wants project rules to live in `AGENTS.md` files that the owner edits directly, not in a plugin database.

## Decision

The lesson store, the `lesson` input of `chief_report`, the `bb chief lessons` and `bb chief lesson` commands, lesson prompt injection and the daily report's Lessons section are removed. Every existing `MIGRATIONS` statement stays verbatim. Reason: the host checks a hash for each index. Appended migrations drop `chief_lessons`, `chief_retros` and `chief_scores`, and delete the `retros_since` row. No code writes `AGENTS.md`.

Supersedes [One gated lesson store](2026-11-13-lesson-lifecycle-gate.md).

## Consequence

- Trade-off: existing lesson rows are deleted on upgrade. The owner copies wanted rules into `AGENTS.md` by hand before the reload.
- Reviewers still enforce repo `AGENTS.md` and `CLAUDE.md` files through `GUIDELINE_RULE`.
- `BUILT_IN_RULES` and `chief.md` stay unchanged.
