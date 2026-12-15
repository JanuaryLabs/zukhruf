# The grid is ordered by declaration and decoded by index

Superseded in part on 2026-12-15 for the grid, `size`, `at` and `sample`: they moved to designs ([ADR 0006](./0006-the-space-says-what-is-legal-and-a-design-chooses-what-to-run.md)). ADR 0006 also replaces the sample decision itself, not only its home. `sample(space, n, random)` is now branch-uniform: it draws each factor's level with equal chance and drops repeats. It no longer draws distinct indices with `random.choice(size, n, { replace: false })`, and `RandomChoice` is replaced by `Random` (`integers`, `random`). The declaration order and the index decoding of the grid stay as this ADR decides, in `grid(space)`.

Status: Accepted 2026-12-07.

Decision-makers: Ezz.

## Context

A sample of 20 configurations from 100,000 should not list the grid. scikit-learn's `ParameterSampler`, when every parameter is a list, draws distinct indices with `sample_without_replacement(grid_size, n_iter)` and decodes each one with `ParameterGrid.__getitem__` (`sklearn/model_selection/_search.py`). Its `ParameterGrid` sorts the parameter names and lets the last one change fastest.

## Decision

- The configuration at index `i` is found by mixed-radix decoding: the last factor changes fastest. Inside a factor, the digit falls in the range of one level; that level's own factors decode the rest.
- The order is the order of declaration, not sorted names: JavaScript objects keep insertion order, and the author's order is the order of the table.
- `sample(n, random)` asks `random.choice(size, min(n, size), { replace: false })` for distinct indices and decodes them. `random` is required: the package draws no randomness of its own, as zukhruf ADR 0004 makes the clock a required input. When `n > size`, the sample is the whole space, as `ParameterSampler` sets `n_iter` to the grid size; it gives no warning, because the package has no logger.

## Considered options

- **Sorted names, as scikit-learn does.** Rejected: the order of the grid would differ from the order in which the author declared and reads the space.
- **Import `@zukhruf/random`.** Rejected: a structural `RandomChoice` accepts its `Generator` and any other source, and keeps the package free of a dependency that a `file:`-linked consumer would load twice.
