# Every Researcher runs in a fresh origin worktree

## Context

A Researcher reused Chief's checkout, which can be older than origin. The task branch sync cannot move a local base that a worktree has checked out.

## Decision

Each `chief_research` run starts its Researcher in a new managed worktree. The base is `chief-research/<base>`, a local ref that Chief owns, pointed at a just-fetched `origin/<base>` before each spawn. Chief moves it only when it wrote the current SHA and no worktree has it checked out. Rejected: reusing Chief's checkout (stale, needs a busy guard), moving the local base (a checked-out base refuses it), and passing `origin/<base>` (the provider fetches it and fails on a fetch error).

## Consequence

- Each run adds one worktree, which Chief's cleanup does not remove.
- Each base ever researched keeps one `chief-research/<base>` local ref.
- A failed fetch starts the run from the cached `origin/<base>` only when a cached SHA exists and the ref passes preparation. Otherwise the run takes the usual fallback with a warning.
- A user branch with the same `chief-research/<base>` name is never moved; the run takes the fallback.
