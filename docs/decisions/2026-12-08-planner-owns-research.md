# One planner researches, asks and plans

## Context

The Architect and the planner were two threads. The Architect ran the research and the design discussion. A second thread then planned from the approved design. Each hop cost tokens and a user approval gate. The split was historical: it kept the research and the plan apart without a reason in the code. Source: Anthropic, "Building agents: when to fold subagents into your main agent loop" (https://claude.com/resources/articles/building-agents-when-to-fold-subagents-into-your-main-agent-loop). It says to split subagents by context, not by problem type, and the model that writes the plan should carry it out.

## Decision

A fresh `chief_plan` planner runs the research stages itself. It asks the user open decisions in its own thread, writes `facts.md`, and reports the waves in the same turn. Its ready report binds a write-once snapshot of `facts.md` to the planner. Epics move to the planner with `mode: "epic"`. The Architect becomes an answer-only Researcher, started by `chief_research`.

## Consequence

- No design.md and no design approval gate exist. The user approves no plan or design before planning.
- `chief_plan architectThreadId` and `undesignedReason` are removed.
- An epic planner gets one advisor review through `chief_consult planThreadId`, as the Architect did.
- An Architect still in a design or epic discussion at deploy time loses its route. Chief finishes it first.
