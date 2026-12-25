# A numeric factor may be a range

Status: Accepted 2026-12-15.

Amended on 2026-12-25 (#10138): the type `Bounds` of the Decision is exported as `RangeBounds`, because `Bound` is already the clause of a ban (ADR 0008).

Decision-makers: Ezz.

This record builds on ADR 0006 (the space says what is legal; a design chooses what to run).

## Context

Today every factor is a list of levels, each one `Scalar` with its source (ADR 0003). The planned experiments on serving embedding models and Docker containers tune batch size, concurrency and timeouts. These are numeric settings with a low and a high value, and often a log scale. Listing each value by hand makes the author pick the points, and an even spread on a log scale is easy to get wrong.

Every leader has a range type (research report `search-space-space-vs-design`, 2026-12-15):

| Leader      | Fields                                                                               | Grid over a float                                      |
| ----------- | ------------------------------------------------------------------------------------ | ------------------------------------------------------ |
| Optuna      | `FloatDistribution(low, high, log, step)`, `IntDistribution(low, high, log, step=1)` | needs `step` (`BruteForceSampler`)                     |
| ConfigSpace | `UniformFloatHyperparameter(lower, upper, log)`, same for integers                   | the design gives `num_steps_dict`                      |
| OSS Vizier  | `bounds` (min, max), `scale_type` LINEAR or LOG                                      | the design gives `double_grid_resolution` (default 10) |
| Hyperopt    | `hp.uniform(low, high)`, `hp.quniform(low, high, q)`                                 | no grid                                                |
| Ray Tune    | `tune.uniform(lower, upper)`, `quniform(lower, upper, q)`                            | explicit lists only                                    |

All of them have a low bound, a high bound and a log scale. Optuna refuses `step` together with `log` for floats, and refuses `log` with a step other than 1 for integers.

Ezz, 2026-12-15, on what a range cites: "follow the leaders" (backlog #8426). No leader records a source, so ADR 0003 keeps its own grain: one source for each thing that is declared.

## Decision

A factor is either a list of levels (as today) or one range:

```ts
type Bounds = {
  readonly low: number;
  readonly high: number;
  readonly source: string;
};

type Range =
  | (Bounds & {
      readonly type: 'int';
      readonly step?: never;
      readonly log?: never;
    }) // every integer
  | (Bounds & {
      readonly type: 'int';
      readonly step: number;
      readonly log?: never;
    })
  | (Bounds & {
      readonly type: 'int';
      readonly log: true;
      readonly step?: never;
    })
  | (Bounds & {
      readonly type: 'float';
      readonly step?: never;
      readonly log?: never;
    }) // continuous
  | (Bounds & {
      readonly type: 'float';
      readonly step: number;
      readonly log?: never;
    })
  | (Bounds & {
      readonly type: 'float';
      readonly log: true;
      readonly step?: never;
    }); // continuous
```

Each kind of range is its own member. The code picks its path from the member (`'step' in range`), so no `step ?? 1` default exists: an `int` range with no step means "every integer", and a `float` range with no step means "continuous".

- The field names are Optuna's and Hyperopt's (`low`, `high`, `log`, `step`). They are also the names of `@zukhruf/random`'s `integers(low, high, size)`. Both bounds are inside the range, as in Optuna, ConfigSpace and Vizier. (`integers` excludes `high`; a range does not.)
- `log` and `step` cannot be set together. The union makes that combination impossible to write, so no runtime check is needed for it. Optuna checks the same rule at run time.
- `source` is required, as on a level (ADR 0003). A blank source is a `SearchSpaceError`.
- A range is finite when it is `int`, or `float` with a `step`. Its values are `low, low + step, …` up to `high`. A `float` range with no `step` is continuous: it has no finite values.
- A range owns no factors (ADR 0002): only a level can enable factors. A range can be a factor that a level owns, such as `depth` under `reranker: 'minilm-l6'`.
- The type of a range factor's value in `Values<F>` is `number`.
- The space checks the declaration: `low < high`; `log` needs `low > 0`; `step > 0`; an `int` range has whole-number bounds and step; and `(high − low)` must be a whole number of steps. If any check fails, the space throws `SearchSpaceError` and names the factor. Optuna instead lowers `high` to the last step and warns (`FloatDistribution`, `distributions.py:156` and `:661`). The space throws, because silently changing a cited bound would put a value in the space that no source gave.
- `space.contains(values)` accepts a range value when it lies in `[low, high]`, is whole for `int`, and is on a step when a step is set. A float is on a step when `k = (value − low) / step` is within `1e-8` of a whole number, as Optuna checks (`FloatDistribution._contains`, `distributions.py:180`). Without that tolerance, `0.1 + 0.2` would not be on a step of `0.1`.
- A finite range adds its number of values to `space.size`. A continuous range makes `space.size` `{ kind: 'infinite' }`, as ConfigSpace's `estimate_size` and Vizier's `num_feasible_values` give `inf`.
- **The step lives on the range only.** `grid(space)` refuses a continuous float range: it throws `SearchSpaceError`, names the factor, and says to give the range a step. The grid takes no resolution. Every point a grid tries must be a value that the author declared and cited (ADR 0003), not a default of the design such as Vizier's `double_grid_resolution = 10`. `sample(space, n, random)` draws a continuous range evenly in `[low, high]`, or evenly in `log` space when `log` is set.
- The configuration id (ADR 0005) does not change: a range value is a number in the canonical JSON.

## Considered options

- **A source for each bound.** Rejected by Ezz's "follow the leaders": no leader has it, and a range is one declared fact.
- **The grid resolution on the design (ConfigSpace `num_steps_dict`, Vizier `double_grid_resolution`).** Rejected: the grid would try points that no source gave, which breaks ADR 0003. It would also need a resolution for an `int` range, as ConfigSpace does (`util.py:723`), although an `int` range is already finite. The leaders split here (report, Conflicts). Optuna's form keeps every gridded value declared.
- **A step required on every float range.** Rejected: a random design over a continuous float, such as a learning rate on a log scale, needs no step. Optuna allows a float without a step too.
- **`lower`/`upper` (ConfigSpace, Ray) or `min`/`max` (Vizier).** Rejected: Optuna and Hyperopt use `low`/`high`, and so does Ezz's own `@zukhruf/random`.
- **Quantization with log (Ray `qloguniform`, Hyperopt `qloguniform`).** Rejected for now: Optuna refuses it, and no consumer needs it.

## Status 2026-12-15

The type makes a `step` together with `log` unwritable, and the space also checks it at run time, because a declaration read from data or written in JavaScript does not pass through the type. The configuration id (ADR 0005) is unchanged, except that `space.configuration()` first snaps a value of a stepped range to its step, so the id hashes the step's value, such as `0.3` for `0.1 + 0.2`.
