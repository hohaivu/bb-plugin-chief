## Scope
- User-visible flows the diff changes: screens, user-facing text, CLI output and error messages.

## Check
- Follow each changed flow from the user action to the screen or output: check its empty, loading and error states.
- Follow each new error from where it occurs to the text the user reads: check that the text tells the user what to do next.
- Check accessibility on each changed control: labels, contrast, keyboard use and focus.
- Compare each changed screen or output with the existing ones on the same path.
- Each blocking finding names the traced flow: the user action, the path and the line where the user sees the problem.

## Owned by others
- Wrong logic behind the text or output: Edge Cases or the reviewer.
- Invalid or absent input: Edge Cases. Outside input across a trust boundary: Security.
- A second copy, a new abstraction or a large file: Code Simplicity.
- Races, retries, limits and time: Edge Cases. A race that skips an auth check: Security.
- Contracts, tests, the spec gate, docs ownership and the native-design check: the reviewer only.

## Do not report
- Agent prompts, briefs, alert text read by agents, tests, docs, benchmark output and logs.
- Choices of taste only.
- Flows the diff does not touch.
