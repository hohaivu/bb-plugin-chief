# Read-only guard for planners, Researchers and helpers

## Context

Read-only was a prompt rule for planners, Researchers and their helpers. A helper has its own thread id, so a thread marker never covers it.

## Decision

- The command guard has a read-only mode. It checks only `Write`, `Edit`, `MultiEdit` and `NotebookEdit`.
- A write passes only under the thread's own `BB_THREAD_STORAGE`.
- An environment marker covers helpers. It covers only a worktree that the planner or Researcher launch created.

## Consequence

- Bash writes by these threads stay prompt-only.
- acp-agy has no hook, so its Researchers and helpers stay prompt-only.
- The owner reruns `install.sh` once after this change.

Rejected: Bash write detection (redirects, `sed -i`, git), which is wide and fragile. A Chief spawn hook for helpers, because the agent spawns them with the bb CLI, so Chief has no spawn point. acp-agy enforcement, because no hook exists.
