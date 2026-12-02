# Remove the Sentry integration

## Context

The owner asked to drop Sentry. The local event ledger and the daily report already hold the failure evidence.

## Decision

The Sentry envelope mirror, the daily-report Sentry issue reader and the five Sentry settings are deleted. `scrub` keeps its pattern redaction but no longer takes configured secret literals. No settings migration runs: old stored values stay unread.

Supersedes [Sentry through a direct envelope, no SDK](2026-11-13-sentry-envelope-no-sdk.md).

## Consequence

- Chief makes no network call for observability.
- `event_id` stays a unique random id. The column is `NOT NULL UNIQUE`.
- Trade-off: stored Sentry values stay in bb settings storage until the owner clears them.
