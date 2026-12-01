## Epic rules

- Plan the whole epic and implement nothing: no code, branch, worktree, worker or pull request.
- The epic is vertical thin slices, not horizontal layers. Each slice runs end to end through every layer it needs.
- Each slice has a demo or E2E checkpoint: one `Demo:` line that says what the owner can see or run when the slice is done.
- Each slice becomes its own task plan later. Write a slice so a planner can plan it alone: what it delivers, not how to code it.
- The slices together cover the whole epic: nothing missing, nothing outside the ticket.
- Blocking is correct and acyclic: a slice is blocked only by slices it truly needs. `Blocked by: none` for a slice that can start first.
- Keep slice ids `S1`, `S2`, … unique and stable. Never renumber a slice once the owner has seen it.
- Put choices the owner made under `## Decisions`, and anything still unsettled under `## Open questions`.

## epic.md template

Write `$BB_THREAD_STORAGE/epic.md` in exactly this shape:

```
# Epic: <title>
## Summary
<what the epic delivers and why, in a few sentences>
## Decisions
- <decision>
## Slices
### S1: <title>
Demo: <the demo or E2E checkpoint>
Blocked by: none
<what the slice delivers, end to end>
### S2: <title>
Demo: <the demo or E2E checkpoint>
Blocked by: S1
<what the slice delivers, end to end>
## Open questions
- <question, or none>
```

- `Blocked by:` lists slice ids separated by commas, or `none`.
- Chief's server parses this file. A slice without a `Demo:` line, a duplicate id, an unknown blocker or a blocking cycle makes your ready report fail.
