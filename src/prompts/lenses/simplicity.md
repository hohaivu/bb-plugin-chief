## Scope
- The structure of the code the diff adds or changes.

## Check
- For each new function or module, search the target's code with `git grep <pattern> <sha>` for existing logic that does the same: name the second copy.
- For each new abstraction, follow its callers: one caller means it is not needed.
- For each new flag or option, follow its values: a type that already encodes them makes it redundant.
- Follow new code and config to a reader: dead code and config that nothing reads.
- Find a file that the diff pushes past about 600 lines.
- Find a smaller diff that gives the same result. Name it.
- A smell is a nit unless a listed contract rules it out.
- Each blocking finding names the traced path: the new code, the existing code or callers it duplicates or serves, with file:line.

## Owned by others
- A bug in that code: Edge Cases or the reviewer.
- Outside input across a trust boundary: Security. Other invalid or absent input: Edge Cases.
- Human-read text and output: UX.
- Races, retries, limits and time: Edge Cases. A race that skips an auth check: Security.
- Contracts, tests, the spec gate, docs ownership and the native-design check: the reviewer only.

## Do not report
- Generated code, lock files, fixtures and deleted code.
- Style that a linter or formatter catches.
