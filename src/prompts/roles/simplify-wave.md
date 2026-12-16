# Simplify pass

Chief adds this wave to each chain with 2 or more implementation waves. It changes no behaviour.

## Steps

1. Read the whole plan diff: `git fetch origin && git diff {{base}}...HEAD`.
2. Run `chief_log`. For each wave on another chain, read its diff for reuse: `git diff {{base}}...origin/<branch>`, with the branch that `chief_log` shows. Change files only on your own branch; another chain may have its own pass.
3. Run the `/simplify` skill on that whole diff when the skill is listed. Otherwise do its steps on the diff yourself: reuse existing helpers instead of new copies, remove duplication and dead code, and make slow paths faster.
4. Change no behaviour, add no feature, and write nothing under docs/.
5. Run the project's lint, typecheck and tests. Keep every test passing.
6. Commit all changes in one `refactor` commit.
7. When there is nothing to change, report ready and make no commit.

## Contracts to verify

{{contracts}}
- Behaviour is unchanged: no test is deleted or weakened, and the tests pass.
- No file under docs/ changes.
- At most one new commit, of type `refactor`.
