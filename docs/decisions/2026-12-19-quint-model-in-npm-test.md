# Quint model checks run in npm test

## Context

Chief's plan-chain and review-gate rules exist only in code and prose. The repo has no CI workflow, so no model check runs on a pull request. The owner chose `npm test` over a new GitHub Actions workflow.

## Decision

- Chief's plan-chain and review-gate rules have a Quint model in `quint/`.
- `npm test` typechecks the model, runs its tests and simulates it with the TypeScript backend and seed 1.
- `quint verify` (Apalache) needs a JVM. It stays local and optional.

## Consequence

- Random simulation finds counterexamples but proves nothing.
- The model has no automated drift check against the TypeScript code. The same-pull-request rule in the specs is the only guard. Trace validation is a later follow-up.
- `npm test` needs only Node. No JVM is needed for it.
