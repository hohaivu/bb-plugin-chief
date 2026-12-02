# Role rules live in instructions

## Context

Skills reached roles weakly. Chief loaded its skill in 2 of 414 sessions. Skills also over-delivered: an advisor got about 8,000 characters of planner text. The [earlier decision](2026-11-13-brief-rules-in-role-skills.md) put the rules in skills and ordered a load in each brief.

## Decision

- Each role and Chief gets its rules from plugin Markdown files under `src/prompts/`, read and filled by `src/prompts.ts`: role rules in `roles/`, Chief text in `chief/`, reviewer and helper text in `review/`, the Architect contract in `architect/`.
- Code keeps every condition that picks text, and every per-run brief. `src/runtime/host.ts` is no longer a prose source.
- The files are plain Markdown, not SKILL.md files. No role loads a skill.
- Instructions are not stored, so the 55,000-character brief problem does not return.

## Consequence

- Each Chief turn carries about 2,000 more tokens. The prefix is cached.
- Supersedes [Brief rules live in role skills](2026-11-13-brief-rules-in-role-skills.md).
