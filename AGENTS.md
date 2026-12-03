# AGENTS.md

## Pull requests

- Agents may merge a PR automatically only when it is clean: review passed with no open findings or questions for the owner, checks pass, and the rebase onto main has no conflicts.
- If anything needs the owner's attention, do not merge. Ask the owner instead.
- Before merging, rebase the branch onto main: `gh pr update-branch <n> --rebase`.
- Wait for checks to pass.
- Merge with squash: `gh pr merge <n> --squash`.
