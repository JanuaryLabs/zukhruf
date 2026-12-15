# A search space is declared as data, so its size, grid and sample need no trial

Superseded in part on 2026-12-15 for the grid, `size`, `at` and `sample`: they moved to designs ([ADR 0006](./0006-the-space-says-what-is-legal-and-a-design-chooses-what-to-run.md)).

Status: Accepted 2026-12-07.

Decision-makers: Ezz.

## Context

Ezz wants to see the whole space of a system's settings, add or remove a level in one place, and know its size before anything runs (agent-plugin session 01149fe3, 2026-12-07). The space of memory-curator `recall` alone has about 100,000 legal configurations.

The leading tools declare a space in one of two ways. Google Vizier (`SearchSpace`), scikit-learn (`param_grid`), Ray Tune (`param_space`) and design-of-experiments declare it as data. Optuna defines it by running the objective: each `trial.suggest_*` call adds a parameter, so the space is known only after trials run, and `GridSampler` needs the space given again as data.

## Decision

A space is a value: factors, each with its levels, built once by `new SearchSpace(factors)`. Its size, its grid, the configuration at an index and a sample all come from that value, with no trial and no callback.

## Considered options

- **Define by run, as Optuna does.** Rejected: the size and the grid would need a run of the objective, which is the cost the space exists to plan.
- **A builder (`space.addFactor(...)`), as Vizier's Python API offers.** Rejected: a builder makes the type of a configuration the type of the last call; a literal object gives TypeScript the whole declaration, so `Values<F>` is exact (ADR 0002).
