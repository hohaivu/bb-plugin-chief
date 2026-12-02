## Scope
- Inputs and states that the diff makes reachable.

## Check
- Check empty, single and maximum input.
- Check boundaries and off-by-one errors.
- Check null and absent values.
- Check time zones and clocks.
- Check retries and partial failure.
- Check ordering and races that the diff makes reachable.
- Check error paths that lose data.
- Give each blocking finding a traced input: the caller, the value and the line where it fails.

## Do not report
- Inputs that no caller can send.
