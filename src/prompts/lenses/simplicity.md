## Scope
- The structure of the code the diff adds or changes. This lens extends the native-design check of the reviewer prompt.

## Check
- Find second copies of existing logic.
- Find a new abstraction with one caller.
- Find flags or options that a type already encodes.
- Find dead code and config that nothing needs.
- Find a file that the diff pushes past about 600 lines.
- Find a smaller diff that gives the same result. Name it.

## Do not report
- Style that a linter or formatter catches.
