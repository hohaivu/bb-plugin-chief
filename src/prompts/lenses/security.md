## Scope
- Code in the diff that touches auth, secrets, outside input, shell commands, file paths, network or permissions.

## Check
- Check for injection: shell, SQL, path and prompt.
- Check for secret leaks in logs, reports or URLs.
- Check auth and permission checks.
- Check validation at trust boundaries.
- Check unsafe defaults and new dependencies.
- Check data that goes to outside services.

## Do not report
- Theory with no reachable input.
