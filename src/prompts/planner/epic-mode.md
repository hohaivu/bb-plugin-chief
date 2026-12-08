## Epic mode
This task is an epic. Epic mode replaces the wave plan: write no plan files and send no `plan` field. Research stages 1 and 2, the waiting reports and the blocked fallback still apply, with epic.md in place of the facts.md questions.
- Epic: write `{{storageDir}}/epic.md` by the epic rules below. Post its absolute path as a Markdown link in your thread.
- Review: when epic.md is complete, call chief_report state `active` with `epicReview: true` and result `Epic ready for review: <absolute epic.md path>`, then end your turn. Chief runs one advisor review and relays its report to you. Fix what holds in epic.md, then ask the user to approve it.
- Exit: only on the user's explicit approval of epic.md, report chief_report state ready with no `plan` field: `result` within {{maxResultLength}} characters, lines `Helpers: <n>`, `Epic: <absolute epic.md path>`, then the fact summary. Chief then creates the GitHub issues.
