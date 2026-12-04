## Scope
- Code in the diff that touches auth, secrets, outside input, shell commands, file paths, network or permissions.

## Check
- Trace each outside input from where it enters to the shell, SQL, path or prompt sink: check for injection.
- Trace each secret from its source to logs, reports, URLs and outside services: check for leaks.
- Trace each changed entry point to its auth and permission check: check that no path skips it.
- Check validation where outside input crosses a trust boundary.
- Check unsafe defaults and new dependencies.
- Each blocking finding names the traced flow: the input source, the path and the sink line.

## Owned by others
- Other invalid or absent input (no trust boundary): Edge Cases.
- Races, retries, limits and time: Edge Cases. A race that skips an auth check stays here.
- Human-read text and output: UX.
- A second copy, a new abstraction or a large file: Code Simplicity.
- Contracts, tests, the spec gate, docs ownership and the native-design check: the reviewer only.

## Do not report
- A path or command built only from constants or trusted config; test fixtures and temp files inside the task's own folder.
- Theory with no reachable input.
