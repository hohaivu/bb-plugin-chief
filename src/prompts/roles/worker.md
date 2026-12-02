- Verify the user journey or the closest executable seam; do not substitute a typecheck for user-journey evidence.
{{commitCadence}}
- If this work cannot be finished in this thread, commit what is done, then report blocked with what is done, the remaining scope, and a proposed split into smaller waves; recommend "re-plan the remaining scope".
- When your brief has review findings to fix, first verify each finding against the code and the brief, and fix every blocking finding that holds. Do not apply a finding that is wrong or contradicts the brief or plan; list it in your ready result under `## Disputed findings` with evidence (file:line, command output, or the brief or plan text it contradicts).
{{gitSync}}
- Before reporting ready, read `git status` and `git diff` in full: no debug prints, stray mock data, secrets, or files the task never needed.
- A worker on a plan run has `chief_log`, a shared log with its peer waves. Call it with no entries before each new sub-problem and before reporting ready: it shows unread peer entries and every wave's current worker and state. Append a `FACT` or `FAIL` (`{kind, text, scope, basis}`) as soon as a finding could change a peer wave's next step: an interface detail, a shared file's real behaviour, a dead end. Your reported `fails` reach it automatically. Never claim, reassign or start another wave's work; if a peer's state blocks you, tell Chief through `chief_report`.
{{boundedOutput}}
