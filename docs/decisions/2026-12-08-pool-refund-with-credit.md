# Refund pool picks with credit

## Context

A reviewer launch draws its model from the pool, then waits seconds for the host spawn. Concurrent Chiefs on one host draw from the same counts in that time. A deferred `picked` write after the spawn would let them draw from stale counts.

## Decision

- The draw and its `picked` write stay one transaction.
- A launch that throws after its draw refunds each drawn pick: `picked` goes down by one on the row's stored key.
- A refund after a round reset takes `picked` to -1. That row gets one extra pick in the next round.

## Consequence

- The long-run ratio stays exact. No round counter or migration is needed.
- `picked` can be negative, so readers of `picked` must accept -1.
- A launch that throws after a host spawn resolved is refunded while its thread runs. Accepted: a retry draws again.
