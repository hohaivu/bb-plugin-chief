# Planning and the Architect are always on

## Context

The owner decided that planning and the Architect always run. Auto-spawn also goes, because a Chief should start only when the owner or a handover asks for one.

## Decision

The `plannerEnabled`, `researchEnabled` and `autoSpawn` settings are deleted.

- Planning is always on. `chief_plan` never refuses for a setting. Before any spawn, it refuses a call with no `architectThreadId`, `revises` or `undesignedReason`: a plan needs an approved design, a revision or a stated reason to skip design. `chief_delegate` refuses a new delegation that has no plan wave, no `replaces` and no `unplannedReason`.
- The Architect is always available to an active Chief. `chief_architect` and `chief_epic` are in every plain and child Chief's tools.
- No Chief starts on plugin load or on a settings change. `ensureChief` stays for `bb chief start`, the RPC `start` and the orphaned-Chief handover.
- The `setResearchSettings` RPC is removed.

## Consequence

- Trade-off: an install that had planning or the Architect off now has both on.
- Stored values of the three settings stay unread in bb settings storage.
- The `unplannedReason`, `undesignedReason` and `skipReview` escape hatches are unchanged.
