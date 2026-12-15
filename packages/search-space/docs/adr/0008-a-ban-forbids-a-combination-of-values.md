# A ban forbids a combination of values

Status: Accepted 2026-12-15.

Decision-makers: Ezz, with a required source on every ban.

This record builds on ADR 0006 (the space says what is legal; a design chooses what to run) and ADR 0007 (ranges).

## Context

Some combinations of two factors cannot run, even though neither factor owns the other. liblinear refuses `penalty: 'l1'` together with `loss: 'hinge'`. A GPU runs out of memory at a large batch size in fp32. ADR 0002 handles only the case where one level enables another factor. There is no way to say "never A = x together with B = y".

Leaders (research report `search-space-space-vs-design`, 2026-12-15):

- **ConfigSpace is the only one that declares bans as data.** `ForbiddenEqualsClause`, `ForbiddenInClause`, `ForbiddenGreaterThanClause` and `ForbiddenLessThanClause` are joined by `ForbiddenAndConjunction`. auto-sklearn declares the liblinear ban this way. Enforcement is by rejection: `sample_configuration` draws extra configurations and drops the banned ones, `generate_grid` skips banned points, and `estimate_size` becomes an upper bound.
- **Covering-array tools (PICT, NIST ACTS, covertable) apply constraints while they build rows.** PICT says that dropping rows afterwards loses valid pairs. covertable's constraints are `eq/ne/gt/lt/gte/lte/in` joined by `and/or/not`.
- **Optuna, Vizier, Ray Tune and Hyperopt have no ban.** They report a trial as failed or infeasible after it runs. A ban must act before a run, so these do not fit.

## Decision

`new SearchSpace(factors, { bans })` takes an optional list of bans, and `space.bans` returns it read-only (ADR 0006). Each ban is a conjunction of clauses plus its source.

```ts
type Clause =
  | readonly Scalar[]
  | {
      readonly gt?: number;
      readonly gte?: number;
      readonly lt?: number;
      readonly lte?: number;
    };

type Ban = {
  readonly when: { readonly [factor: string]: Clause };
  readonly source: string;
};
```

- A configuration is banned when every factor named in `when` exists in it and its value matches the clause. A list clause matches when the value is in the list (ConfigSpace `ForbiddenInClause`). A bound clause matches a number that satisfies every bound given (`ForbiddenGreaterThanClause`, `ForbiddenLessThanClause`). A ban that names a factor the configuration does not have does not match (ConfigSpace sets an inactive hyperparameter to NaN, and a clause on NaN is not forbidden: `forbidden.py:1099`).
- A ban is a conjunction (`ForbiddenAndConjunction`). Two bans are an "or". This needs no `or` or `not` operator.
- `source` is required, as on a level (ADR 0003): a ban is a fact about the system, such as a code line or a document, and it must say where the fact comes from.
- The space checks each ban when it is built, and throws `SearchSpaceError` when the ban:
  - names a factor that does not exist anywhere in the tree,
  - gives a list value that is not a level of that factor,
  - gives a bound clause for a factor that is not a range, or a list clause for a continuous range,
  - names two factors that never appear together (the factors of two levels of one factor, ADR 0002),
  - has no clause, gives a bound clause with no bound (`{}`), or has a blank source.
- `space.contains(values)` is false for a banned configuration, and `space.configuration(values)` throws `SearchSpaceError` for it and names the ban and its source.
- With at least one ban, `space.size` is `{ kind: 'atMost', count }` when the space is finite, as ConfigSpace's `estimate_size` gives an upper bound. A continuous range keeps it `{ kind: 'infinite' }`. The space does not count around bans exactly: no leader does, and an exact count over ranges and conditional factors needs an enumeration of the grid.
- The space exposes its bans as read-only data, not only through `contains`. A pairwise design passes them to its generator as constraints while it builds rows (PICT, covertable). A grid or a random design rejects banned configurations through `contains`.
- **`grid(space).at(i)` on a banned index** throws `RangeError` and names the ban and its source. This is the same error kind as an index outside the grid: both are positions with no configuration. Iteration over the grid skips banned indices, as ConfigSpace's `generate_grid` skips a `ForbiddenValueError` (`util.py:812`). A stored index never points at a hole, because iteration never yields one.

## Considered options

- **covertable's `Expression` as the ban shape**, so that the pairwise design passes bans through with no translation. Rejected: covertable's constraints say what a row must satisfy, so a ban becomes `not(and(...))` there in any case. covertable does not export its evaluator (`evaluate.d.ts` is outside its `exports` map), so `space.contains` would need our own evaluator for a larger language (arithmetic, `fn`, `ne`). It would also make the space, the stable core, depend on the library of one design (Stable Dependencies). covertable reads an absent field as "unknown" (Kleene logic) and our ban reads it as "no match", so the pairwise design translates absent factors in any case. The translation is a few lines in the pairwise design (ADR 0009).
- **A predicate function (`ban: (values) => boolean`).** Rejected: a covering-array generator cannot read a function, a host cannot print it next to its source, and a declaration-time check cannot see which factors it names. covertable accepts `fn` only with a list of the factors it `requires`, as a last resort.
- **Count exactly around bans.** Rejected: no leader does it. Inclusion–exclusion over bans is exponential in the number of bans that overlap, and it does not work with continuous ranges.
- **`or` and `not` operators (covertable, ConfigSpace `ForbiddenOrConjunction`).** Not now: two bans already make an "or", and no consumer needs `not`. They can be added without changing the shape.
- **Cross-factor relations (ConfigSpace `ForbiddenLessThanRelation`: "a < b").** Not now: no consumer needs them.
- **A ban without a source.** Rejected: ADR 0003 applies to every fact that is declared in the space.
- **`at(i)` returns `undefined` on a hole.** Rejected: every caller would have to check for `undefined`, although a hole is reached only by an index that iteration never gives.
- **Renumber the grid so that it has no holes.** Rejected: that needs an exact count around the bans, which no leader computes (see above).
- **Bans on `factors`, beside the levels.** Rejected: a ban names factors from different branches of the tree, so it belongs to the space, not to one factor. ConfigSpace adds forbidden clauses to the space too (`add(ForbiddenAndConjunction(...))`).

## Status 2026-12-15

Ezz narrowed the type of `when` (review of the space layer, finding 4). The wide `Clause` above let bans compile that the space refuses when it is built: a bound on a factor of levels, a list value that is not a level, a string listed for a range, a list for a continuous range. `Ban<F>` now maps each factor name to the clause its declaration accepts:

- a factor of levels takes a non-empty list of its own values, with their literal types;
- a range with a step, or an `int` range, takes a non-empty list of numbers or a `Bound`;
- a continuous range takes a `Bound` only.

A name declared under two levels of one factor takes the clause of either declaration. `when` stays partial, and a `when` with no factor is still refused when the space is built. The runtime checks stay, for JavaScript callers and bans read from data. `Clause` remains the union of every clause form. The type claims are in `src/ranges-and-bans.types.test.ts`.
