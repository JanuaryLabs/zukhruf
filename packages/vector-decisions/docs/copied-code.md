# Code copied in this package

The Rule of Three counts places, not packages. Code that a second place needs is copied, and it is extracted only when a third place needs it. While copies exist, a fix in one copy goes into each copy, and the commit names each file.

## Test helpers in two places

**`refused` that gives the refused requests of the fixture for one code.**

- Places: `src/service/decision-service.network.spec.ts` and `src/service/indexes.network.spec.ts`.
- Same: the code. Each filters `golden.refused` by the code and asserts that the fixture has at least one such request.
- Differs: each reads the `golden` of its own file, so the requests are of another fixture.

**`assertClose` of two arrays of numbers.**

- Places: `src/gradients/gradients.test.ts` and `src/gradients/lbfgs.test.ts`.
- Same: each asserts the same length, then that each number of `actual` is near the number of `expected` at its index, with a message that names the label, the index and both numbers.
- Differs: `gradients.test.ts` takes the tolerance as a parameter and bounds the difference by `tolerance · max(1, |expected|)`; `lbfgs.test.ts` bounds it by `GOLDEN_TOLERANCE · |expected|`, a purely relative bound.
