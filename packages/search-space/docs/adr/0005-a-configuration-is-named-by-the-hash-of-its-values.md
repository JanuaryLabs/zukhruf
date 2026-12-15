# A configuration is named by the hash of its values

Superseded in part on 2026-12-15 for `configuration.index`. ADR 0006 removes `configuration.index`. An index is a position in one design, such as `grid(space).at(i)`, not a property of a configuration ([ADR 0006](./0006-the-space-says-what-is-legal-and-a-design-chooses-what-to-run.md)). The id decision stays as written.

Status: Accepted 2026-12-07.

Decision-makers: Ezz.

## Context

An experiment stores a result for each configuration (a run file, a score). When a level is added later, the indices of the grid shift, so an index cannot name a stored result. Optuna and Vizier number trials as they run; that number names a run, not a configuration.

zukhruf's `@zukhruf/embedding-cache` names a stored vector by the SHA-256 of what made it (its ADR 0003).

## Decision

`configuration.id` is the SHA-256 (node:crypto) of `JSON.stringify` of the values with their keys sorted, in hexadecimal. The same values give the same id in any space and in any order of declaration. `configuration.index` stays, for the position in this space only.

## Considered options

- **The index as the name.** Rejected: it changes when the space changes.
- **A readable name (`reranker=off,rrfK=60`).** Rejected: long and fragile for file names; the values are always next to the id.
