# Reviewer token budget: lean brief, first-launch helpers, opt-in re-review

## Context

The owner's usage export of 2026-12-08 shows 1,258 reviewer and helper requests, 130.5M input tokens and 0.3M output tokens. It also shows two usage-limit hits after bursts of parallel gates. The median reviewer request held 101k input tokens. One review read 6 plan waves and 10 full reports before it started.

## Decision

- Lens helpers run only on a gate's first reviewer launch. A replacement reviewer and the advisory re-review get none.
- The advisory re-review is opt-in. Chief starts it only when it decides one is needed.
- The reviewer brief inlines each reviewed wave's contracts and success criteria. Full reports and plan files are read on demand.
- A reviewer views at most 20 images, and a helper at most 5. Only changed images count.
- A cross-Chief concurrency cap was considered and not chosen.

## Consequence

- Each gate gets less context. A reviewer may skip context that it does not open.
- A scope-drift finding needs its plan wave file. The reviewer reads that file before it files the finding.
- A fix commit gets no automatic second review.
