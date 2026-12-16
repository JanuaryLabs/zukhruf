# Code copied in this package

The Rule of Three counts places, not packages. Code that a second place needs is copied, and it is extracted only when a third place needs it. While copies exist, a fix in one copy goes into each copy, and the commit names each file.

## The Fisher-Yates shuffle

**`shuffle`: the Fisher-Yates shuffle over `random.integers(0, last + 1, 1)`.**

- Places: `src/designs/sample.ts` (`shuffle`, source; ADR 0006: shuffle the rest of the grid when draws stop adding configurations) and `src/designs/runs.ts` (`shuffle`, copy; ADR 0010: shuffle each replicate of each block).
- Same: the whole function. Nothing changed.
- Rule: mirror every fix in both copies and name both files in the commit. Strike 2: two places do not justify a shared helper.
- At strike 3, do not move the copy into a helper. `@zukhruf/random`'s `Generator` already has `permutation(n)` and `shuffle(values)`. Add `permutation` to the structural `Random` interface (ADR 0006), and let every place call it, so the package keeps no shuffle of its own. Backlog: zukhruf #8465.

## Tests in two places

**The design of `gsd([3, 4, 6], 4)` in the pyDOE3 docstring.**

- Places: `src/designs/gsd.test.ts` (the expected design of the port) and `src/designs/fractional.test.ts` (`GSD_3_4_6_BY_4`, the branch that `fractional` must take).
- Same: the 18 rows, as pyDOE3 prints them.
- Rule: a fix to the rows goes into both files, and the commit names both. Strike 2: a third place moves the rows into `src/testing`.

## Found when copy-check began to read shipped code (2026-12-16)

| Copy                            | Source                                                             | What changed |
| ------------------------------- | ------------------------------------------------------------------ | ------------ |
| `compareKeys` in `src/space.ts` | The same in `packages/snapshot-differential/src/snapshot-state.ts` | Nothing.     |
