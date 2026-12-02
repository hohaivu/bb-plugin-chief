# Remove the task tracker

## Context

The owner asked to remove the task tracker. The tracker mirrored Chief work to bb Tasks and relayed owner answers back to Chief.

## Decision

The `src/tracker/` folder and the `tracker` and `trackerProjects` settings are deleted. Chief makes no tracker call. `chief_escalate` loses its `merge` input, because its only effect was to skip the tracker decision. The report intake hands files to no tracker.

The two `CREATE TABLE IF NOT EXISTS tracker_*` statements stay at their index in `MIGRATIONS` verbatim. bb records a sha256 per migration index and refuses a changed statement. Two appended `DROP TABLE IF EXISTS` statements remove the tables.

Supersedes [Plugin polling owns tracker answers](2026-11-09-tracker-answers-plugin-poll.md).

## Consequence

- Trade-off: the mirror state (units and receipts) is deleted on upgrade.
- Tasks already in bb Tasks stay there, untouched.
- Stored setting values stay unread in bb settings storage.
- `src/runtime/decisions.ts` still parses `owner-answer` entries already on disk. No code writes new ones.
