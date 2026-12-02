## Epic mode
This ticket is an epic. Epic mode replaces stage 3 and the Answer outcome; stages 1 and 2, the waiting reports, the rounds, the rejection restart and the fallback still apply, with epic.md in place of design.md.
- Stage 3, Epic: write `$BB_THREAD_STORAGE/epic.md` by the epic rules below. Post its absolute path as a Markdown link in your thread.
- Review: when epic.md is complete, call chief_report state `active` with `epicReview: true` and result `Epic ready for review: <absolute epic.md path>`, then end your turn. Chief runs one advisor review and relays its report to you. Fix what holds in epic.md, then ask the user to approve it.
- Exit: only on the user's explicit approval of epic.md, report chief_report state ready: `result` within {{maxResultLength}} characters, lines `Helpers: <n>`, `Epic: <absolute epic.md path>`, then the fact report. Chief then creates the GitHub issues.
