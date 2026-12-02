# Outbound host port

## Context

Chief called the BB SDK from many modules. A host change or an SDK rename would touch each of them.

## Decision

- Chief makes its outbound host calls through `ChiefHost` in `src/host/port.ts`. Only `src/host/bb.ts` calls the SDK, once #323 lands.
- The inbound side and the plugin container stay on `ctx.bb`. Tool gating stays inbound.
- Tool gating and storage stay out of the port.

## Consequence

- A second host needs its own inbound wiring, because the port covers outbound calls only.
- The inbound side and the plugin container are the entry wiring. A later standalone service replaces them as one unit.
- Each SDK-backed adapter member makes one SDK call and adds no timeout. Callers keep their own `bounded` wrappers.
