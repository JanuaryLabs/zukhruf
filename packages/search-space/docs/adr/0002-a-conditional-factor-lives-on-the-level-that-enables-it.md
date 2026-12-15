# A conditional factor lives on the level that enables it

Status: Accepted 2026-12-07.

Decision-makers: Ezz.

## Context

Some factors mean nothing under some levels of another factor: a reranker's depth when the reranker is off, a chunk overlap when chunking is off. Ezz's rule _make illegal states unrepresentable_ (CLAUDE.md) asks that such a configuration cannot be built.

Leaders: Google Vizier gives a parameter children that exist only for chosen values of the parent (`parameter_config.py`, `ParameterConfig` children). scikit-learn takes a list of grids, one dict for each branch. Optuna uses an `if` in the objective. Ray Tune nests dicts.

## Decision

A level may own `factors`. They exist only in the configurations that choose that level. Factor names are unique in the whole tree, so a configuration's `values` stay flat, as Vizier's trial parameters and scikit-learn's dicts are flat. The type `Values<F>` is a union with one member per branch, so `depth` cannot be read where the reranker is off.

## Considered options

- **A list of separate grids, as scikit-learn takes.** Rejected: each branch repeats every shared factor, so a level added to a shared factor must be added in every dict.
- **Nested values (`values.reranker.depth`).** Rejected: every consumer would walk the tree to read one setting; flat names with a discriminated union read directly and still forbid the illegal field.

## Status 2026-12-07

The first space (memory-curator recall) has two levels of one factor, `search: dense` and `search: hybrid`, that each need an `embedder` factor. Two levels of one factor never appear in one configuration, so their factors never collide in the flat values. The rule becomes: factor names are unique among the factors that can appear together (ancestors and descendants, the factors of one level, and the subtrees of different factors); the factors of two levels of one factor may share a name, and `Values<F>` gives each branch its own type. Values stay flat, as decided.
