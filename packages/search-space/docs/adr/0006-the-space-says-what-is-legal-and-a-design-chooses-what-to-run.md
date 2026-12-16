# The space says what is legal; a design chooses what to run

Status: Accepted 2026-12-15.

Amended on 2026-12-17 (backlog #8465): `random` gains `permutation(n): number[]`, the method of `@zukhruf/random`'s `Generator`, and a stalled sample takes the rest of the grid in that order instead of the package's own Fisher-Yates through `random.integers`. With the same seed, a stalled sample gives other configurations than before; `screening` and `runs` call it too.

Decision-makers: Ezz, with the review of session littlebit-cf (a `sample` that always ends; `grid.size` typed, `grid.length` for `at(i)`).

This record supersedes the parts of ADR 0001 and ADR 0004 that put the grid, `size`, `at(i)` and `sample` on `SearchSpace`.

Review note, 2026-12-15: Ezz approved two changes to "It always ends". The review found that a finite space listed its whole grid after the stall, so a space of 10^10 indices with a ban never ended, and that an infinite space with no bans threw while it still held new configurations.

- **A finite space** lists the rest of the legal grid only when the grid has at most 200,000 indices (`LISTABLE` in `designs/sample.ts`). The limit comes from a measurement: listing costs 0.6 to 8.3 µs an index, so 200,000 indices list in at most about 1.7 s. A larger grid throws `SearchSpaceError` that gives the count found and the source of each ban.
- **An infinite space** then draws only the levels whose factors hold a continuous range, directly or under a level, because only those give new configurations without end. Other factors and ranges draw as before. When 1,000 of those draws in a row add no configuration, it throws `SearchSpaceError` that gives the count found and the source of each ban.

## Context

`SearchSpace` holds the factors and also is the grid: `size`, `at(i)`, iteration and `sample(n, random)` all decode an index of one finite grid with no gaps (ADR 0004). Five gaps do not fit that shape (backlog #8426, #8427, #8428, #8437, #8438):

- A float range has no finite grid (#8426).
- A forbidden combination makes holes in the grid (#8428).
- Pairwise (#8427) and fractional factorial (#8438) are designs other than the grid and the random sample.
- Run order, replication and blocking (#8437) are properties of a design (FrF2: `randomize`, `replications`, `blocks`).

Every leader that has both a grid and a random draw keeps them out of the space object (report `search-space-space-vs-design`, lines 22-30, 94-102):

- ConfigSpace has `ConfigurationSpace`, which holds the space, its conditions and its forbidden clauses. Its designs are separate: `generate_grid(space, num_steps_dict)` and `sample_configuration(n)`, plus SMAC's `*InitialDesign` classes.
- OSS Vizier has `SearchSpace` for the space and `GridSearchDesigner`, `QuasiRandomDesigner` and `RandomDesigner` for the designs.
- scikit-learn has one `param_grid` dict and two classes over it, `ParameterGrid` and `ParameterSampler`.
- Optuna has distributions for the space and samplers for the design.

There is one exception. Ray Tune puts `grid_search` inside `param_space`, and the report lists it under "Not a fit".

The random designs of the leaders are branch-uniform: at each parent, they first draw the parent's level with equal chance, then draw the children of that level. ConfigSpace, Optuna, Ray Tune and Hyperopt work this way, and so does scikit-learn's path for distributions (report lines 76-89). The one tool that is configuration-uniform is scikit-learn's all-lists path, and that is what littlebit does today. Measured on 2026-12-15 on the README space, `P(reranker = off)` was 0.3332, not 1/2 (`/tmp/ss-bias/bias.ts`, backlog #8431).

## Decision

### The space

`SearchSpace` (`src/space.ts`) holds only what is legal:

- `factors`: the checked, read-only declaration. ADR 0002 and ADR 0003 stay as they are. Today a factor's domain is its list of levels. ADR 0007 adds a range domain (`low`, `high`, `log`, `step`, `source`).
- `bans`: the forbidden combinations as read-only data. ADR 0008 defines their shape. Today the list is empty.
- `contains(values): boolean`: checks that the values choose one level, or one in-range value, for each factor that exists under the chosen levels, and that they match no ban.
- `configuration(values): Configuration<F>`: builds the configuration for these values. It throws `SearchSpaceError` when `contains(values)` is false. A consumer uses it to run a stored configuration again from its values, as pytest re-runs a test from its id and Optuna uses `enqueue_trial(params)` (backlog #8089).
- `size: Size`: how many configurations the space holds. The type keeps the three facts apart, because one number cannot tell an exact count from an upper bound (ConfigSpace's `estimate_size`):

  ```ts
  type Size =
    | { kind: 'exact'; count: number }
    | { kind: 'atMost'; count: number } // bans make holes; the count includes them
    | { kind: 'infinite' }; // a continuous range
  ```

`Configuration` is `{ id, values }`. It loses `index`, because an index is a position in one design, not a property of a configuration. ADR 0005 is otherwise unchanged.

### The designs

Each design is a function that takes the space and returns what to run (`src/designs/*.ts`). This follows ConfigSpace's free functions and scikit-learn's classes over one declaration.

- `grid(space): Grid` (`designs/grid.ts`) is the full factorial design. Iteration and `at(i)` are decoded as ADR 0004 says: declaration order, last factor fastest.
  - `length: number` is the index range of `at(i)`, from 0 to `length − 1`.
  - `size: Size` can only be `exact` (no bans, `count === length`) or `atMost` (with bans, `count === length`, including the holes). It is never `infinite`.
  - `grid(space)` refuses a space whose size is `infinite` and throws `SearchSpaceError` naming the factor. A continuous float range must declare a `step` (ADR 0007). The grid takes no resolution of its own, because every grid point must be a value the author declared and cited (ADR 0003).
  - Bans make holes in the index range. Iteration skips the holes, as ConfigSpace's `generate_grid` skips a `ForbiddenValueError`. `at(i)` on a hole throws `RangeError`, which names the ban and its source (ADR 0008).
- `sample(space, n, random): Configuration<F>[]` (`designs/sample.ts`) is the random design. It is branch-uniform: it draws each factor's level with equal chance, then draws the factors of the chosen level. A range is drawn in `[low, high]`, on the log scale when `log` is set (ADR 0007). It drops a draw whose id is already in the sample, as SMAC dedupes, and drops a draw that `contains` rejects, as ConfigSpace rejects forbidden draws. It stops when it has `n` configurations.
  - **It always ends.** When 1,000 draws in a row add no configuration:
    - In a finite space (`exact` or `atMost`), it lists the legal configurations not yet chosen, in grid order, shuffles them with `random`, and takes enough to reach `n`. When `n` is at least the number of legal configurations, the result is the whole legal space in a random order, as today.
    - In an infinite space, it throws `SearchSpaceError` naming the bans, because they reject almost every draw.
- `random` is structural, as ADR 0004 already makes it. It changes from `choice` to `{ integers(low, high, size): number[]; random(size): number[] }`, the methods of `@zukhruf/random`'s `Generator` (`generator.ts:22`, `:40`). Branch-uniform draws need `integers`, and ranges need `random`.
- Later designs follow the same shape: `pairwise` (ADR 0009, #8427), run order, replication and blocking (ADR 0010, #8437), and `fractional` (ADR 0011, #8438).

### What a design may ask of the space

This is the contract between ADR 0007 and ADR 0008 (the space) and ADRs 0009-0011 (the designs):

1. `space.factors`: each factor's domain, either finite levels or a range. A level may own factors.
2. `space.bans`: the bans as data. A covering array must apply them while it builds rows, because dropping a row afterwards loses pairs (PICT, `pict.md:104`).
3. `space.contains(values)`: the final check for a grid or a random design.
4. `space.size`: whether a finite design is possible at all.

### Files and owners

| File                                                                         | Holds                                                                                                                         |
| ---------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `src/space.ts`                                                               | `SearchSpace`, `Configuration`, `Size`, the types and `SearchSpaceError`. Owner for ADRs 0007 and 0008: session littlebit-cf. |
| `src/designs/grid.ts`, `src/designs/sample.ts`, and later `src/designs/*.ts` | The designs. Owner: session littlebit-2c.                                                                                     |
| `src/index.ts`                                                               | The exports. Each session adds only its own lines.                                                                            |

## Changes a caller sees

- `space.size` becomes `Size`. For the old number, use `grid(space).length`.
- `space.at(i)` and iteration over `space` become `grid(space).at(i)` and iteration over `grid(space)`.
- `space.sample(n, random)` becomes `sample(space, n, random)`. With the same seed, it draws different configurations than before: the draws are now branch-uniform, and `random` needs `integers` and `random` instead of `choice`.
- `configuration.index` is removed. A consumer numbers the runs by their position in the design. It runs one configuration again with `grid(space).at(i)` or `space.configuration(values)`.
- Callers to move: agent-plugin `skills/memory-curator/eval` (`run.ts:87`, `:111`, `:117`, `:126`; `print.ts:75`, `:81`) and the recipes in `docs/recipes`. The tokenshare lab's vendored copy (`faults.ts:535`, `:874`) moves under tokenshare #8432.

## Considered options

- **Keep the designs as methods of `SearchSpace` (`space.grid()`, `space.pairwise()`).** Rejected. Each new design would add to one class, and a method such as `at(i)` would exist on spaces where it means nothing, such as a space with a continuous range. No leader except Ray Tune mixes the two.
- **Keep `sample` configuration-uniform, as scikit-learn's all-lists path does.** Rejected. It is the single outlier among the leaders (report line 89). It cannot draw from a continuous range. It also gives a level that owns many factors most of the draws, so a branch with many nested factors gets almost all the runs.
- **Allow repeats in `sample`, as most leaders do.** Rejected. A repeated configuration costs a whole run and adds no information. SMAC also dedupes its initial designs.
- **`size: number` with `Infinity`, and no flag for an upper bound.** Rejected. A count with holes and an exact count would have the same type, and a caller could not tell them apart.
- **Keep `configuration.index`.** Rejected. A random draw, a pairwise row or a fractional run has no grid index. A field that is meaningful only for one design is filler in all the others.
