# A neighbourhood design changes one factor of a chosen configuration at a time

Status: Accepted 2026-12-17 (backlog #8819).

Decision-makers: Ezz.

This record builds on ADR 0002, ADR 0006, ADR 0007 and ADR 0008.

## Context

After an experiment has a winner, the next question is local: "does any single change to the winner do better?". Changing one factor at a time is the right tool for that question, and the wrong one for "which factors matter" (ADR 0013). The optimize skill built this design itself (`screen`, from its baseline); it belongs in the package beside the other designs (ADR 0006).

What the tools do (report `search-space-screening-algorithm`, Q4):

- ConfigSpace 1.2.2 `get_one_exchange_neighbourhood(configuration)`: a categorical takes each of its other values; a numeric takes 4 draws from Normal(current, 0.2·range), random under a seed. A change that activates children sets each to its **default**; children whose condition no longer holds are removed. Forbidden neighbours are skipped.
- Dakota `centered_parameter_study`: from a centre point, ±1..n steps per variable, one variable at a time; for a discrete set the step is an index offset.

## Decision

`neighbourhood(space, configuration): Configuration<F>[]` (`src/designs/neighbourhood.ts`).

- **Which factors.** Each factor that exists under the configuration's chosen levels, in grid order (ADR 0004).
- **A factor of levels** takes each of its other levels, in declared order (ConfigSpace).
- **A range with a step, or an `int` range,** takes the step below and the step above the configuration's value (Dakota's ±1 index); a step past a bound is left out.
- **A continuous range** has no next step: `SearchSpaceError` names it, as `grid` and `fractional` refuse it.
- **A level that owns factors.** Its owned factors take their **first declared level** (a range: its `low`), since a level carries no default; the old level's owned factors are removed (ConfigSpace's rule, with "first level" as the default).
- **Bans.** A neighbour that `contains` refuses is left out.
- The configuration itself is not in the result: the caller holds it.

## Considered options

- **ConfigSpace's random numeric neighbours.** Rejected: random draws are not on the declared steps and change with the seed; a range with steps has exact neighbours.
- **±n steps (`steps_per_variable`).** Not now: the one consumer uses ±1; add it when a second needs it.
- **Ordered levels as ±1 index.** Rejected: the package does not know whether a list of levels is ordered; a numeric order belongs in a range.
- **A `default` field on a level.** Rejected for now: it would change every declaration for one design.
