# AGENTS.md

## Pull requests

- Agents may merge a PR automatically once it is done: review passed and the work is complete.
- Before merging, rebase the branch onto main: `gh pr update-branch <n> --rebase`.
- Wait for checks to pass.
- Merge with squash: `gh pr merge <n> --squash`.
