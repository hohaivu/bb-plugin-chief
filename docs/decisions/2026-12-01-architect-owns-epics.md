# The Architect owns epics

## Context

Planner epic mode wrote the epic issue and its slices with a planner, and it needed its own advisor and revision path. Epic rules lived in a TypeScript string in the planner brief.

## Decision

The Architect writes the epic as epic.md, and `chief_epic` creates the GitHub issues from an approved snapshot. The epic rules live in `src/architect/epic-rules.md`. The build copies that file next to the bundle, and a dist check verifies the copy.

## Consequence

- Planner epic mode, `plan_epic` and `chief_plan epic` are removed.
- The rules are a Markdown file. The trade-off is an explicit copy step and a dist check, instead of a TypeScript constant.
- Slices do not link to the epic in storage. The GitHub issues hold the links.
- An epic gets one advisor review and no review loop.
