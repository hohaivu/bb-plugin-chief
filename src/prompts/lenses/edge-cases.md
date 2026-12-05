## Scope
- Inputs and states that the diff makes reachable.

## Check
- Trace each changed input from its callers to its use: check empty, single and maximum input, null and absent values.
- Trace each changed loop, index and limit: check boundaries and off-by-one errors.
- Trace each time value from its source: check time zones and clocks.
- Trace each changed failure path: check retries, partial failure and error paths that lose data.
- Trace each shared state the diff changes: check ordering and races that the diff makes reachable.
- Each blocking finding names the traced input: the caller, the value and the line where it fails.

## Owned by others
- Outside input across a trust boundary: Security. A race that skips an auth check: Security.
- Human-read text and output: UX. Wrong logic behind it stays here.
- A second copy, a new abstraction or a large file: Code Simplicity. A bug in that code stays here.
- Contracts, tests, the spec gate, docs ownership and the native-design check: the reviewer only.

## Do not report
- A rename, a move or a pure refactor with no new branch.
- Inputs that no caller can send.
