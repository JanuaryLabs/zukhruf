# Every level names the source that put it in the space

Status: Accepted 2026-12-07.

Decision-makers: Ezz.

## Context

Ezz, 2026-12-07: "use GIGO" — garbage in, garbage out: an experiment over guessed levels finds the best guess. His rule for evals (memory standards-not-inventions-in-evals) asks that every part come from a named source. datahub's chunk-size eval already wrote a source beside each setting, in a comment (`proposal-chunks/run.ts:16-21`).

No leading tool records why a value is in its space.

## Decision

`Level.source` is a required string: the document, the code line or the default of a leading tool. A blank source is a `SearchSpaceError`. The source travels with the level in `space.factors`, so a host prints it beside the level.

This decision is this package's own; no leader has it.

## Considered options

- **Sources in comments, as datahub's eval does.** Rejected: a comment cannot be checked, printed or reviewed with the table; a required field can.
