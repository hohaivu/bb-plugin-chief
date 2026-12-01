# The Architect picks its outcome

## Context

Chief chose between a design and a fact answer with a `design` flag on the call. Chief decided before any facts existed. A column `research_design` then told nextAction which lines to show.

## Decision

Chief passes no design flag. The Architect decides whether the question needs an approved Design or only an Answer. A Design result carries a `Design:` line, and nextAction keys on that line.

## Consequence

- The `design` param and the `research_design` column are removed.
- nextAction reads the `Design:` line of the ready result. It cannot read a file, so the line is the signal.
- A Design still needs the user's approval, and `chief_plan` still needs `design.md`.
