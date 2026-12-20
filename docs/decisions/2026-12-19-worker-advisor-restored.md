# Worker advisor is restored, read-only and non-gating

## Context

Commit ee6fb54 (#245) removed the worker consult with the tester flow. The stall, stop and failed reroute text still named `chief_consult (workerThreadId)`, so that call was refused.

## Decision

- `chief_consult` takes `workerThreadId` again: an optional advisor for a stuck, looping, blocked or failed worker, one open per worker.
- The advisor runs in the worker's own environment, so it sees uncommitted and unpushed state. It never gates `chief_delegate (replaces:)` or `chief_complete`.
- Owner decision (option a): keep the file-tool guard and the brief rule, with no guard code change. The guard refuses file-write tools only. The advisor's shell writes, commits and pushes are forbidden by its brief, not enforced.

## Consequence

- This supersedes the worker-consult removal of #245. The tester parts stay removed.
- The advisor shares the worker's worktree, protected by the read-only thread marker and its brief, not a separate checkout. A Bash write by it is not refused. See the [Command Guard limits](../specs/plan-chains.md#command-guard).

Rejected: a fresh worktree with diff capture, because it would not see the worker's uncommitted state.
