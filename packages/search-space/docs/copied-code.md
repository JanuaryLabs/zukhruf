# Code copied in this package

The Rule of Three counts places, not packages. Code that a second place needs is copied, and it is extracted only when a third place needs it. While copies exist, a fix in one copy goes into each copy, and the commit names each file.

## Tests in two places

**The design of `gsd([3, 4, 6], 4)` in the pyDOE3 docstring.**

- Places: `src/designs/gsd.test.ts` (the expected design of the port) and `src/designs/fractional.test.ts` (`GSD_3_4_6_BY_4`, the branch that `fractional` must take).
- Same: the 18 rows, as pyDOE3 prints them.
- Rule: a fix to the rows goes into both files, and the commit names both. Strike 2: a third place moves the rows into `src/testing`.

## Found when copy-check began to read shipped code (2026-12-16)

| Copy                            | Source                                                             | What changed |
| ------------------------------- | ------------------------------------------------------------------ | ------------ |
| `compareKeys` in `src/space.ts` | The same in `packages/snapshot-differential/src/snapshot-state.ts` | Nothing.     |
