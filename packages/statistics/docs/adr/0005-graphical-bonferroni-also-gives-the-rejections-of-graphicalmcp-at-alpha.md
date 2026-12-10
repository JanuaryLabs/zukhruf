# GraphicalBonferroni also gives the rejections of graphicalMCP at alpha

Status: Accepted 2026-12-10 (backlog #7746).

Decision-makers: Ezz, on `test(pValues, { alpha })` with graphicalMCP's rule (2026-12-10).

ADR 0004 gave `GraphicalBonferroni` the adjusted p-values only, and a caller rejected a hypothesis when its adjusted p-value was at most alpha. It turned down graphicalMCP's `rejected` output on the claim that graphicalMCP rounds to 10 digits "to keep its two copies in step". That claim is wrong. The sweep carries weight over edges such as 1/3 in doubles, so an adjusted p-value that equals alpha in theory can come out a few ulps above it. In the family of `ManyToOneVerdicts` of `@zukhruf/evals` with 2 changes and 3 secondary scores each (p 0.01 and 0.05 for the primary scores, 0.001 for each secondary score of change 1 and 0.5 for each of change 2), the weight that comes back to P2 is a few ulps below 1/2, and its adjusted p-value is 0.05000000000048254, in graphicalMCP and here alike. `adjusted <= 0.05` is false. graphicalMCP rejects P2 at 0.05: `graph_test_shortcut` decides with `rejected <- round(adjusted_p, 10) <= alpha` (R/graph_test_shortcut.R:162), and `graph_test_closure` explains why: "Hypothesis weights can be off by floating point differences that are larger than the machine epsilon, and an adjusted p-value that equals `alpha` in theory should still lead to a rejection" (R/graph_test_closure.R:315-319). It has a regression test for it, "adjusted p that exceeds alpha by floating point diff is rejected" (tests/testthat/test-graph_test_shortcut.R:168-187). gMCP 0.8-17 allows a tolerance at the same step (`all.equal` in `getRejectableNode`). So the decision is a fact of the procedure, not of a host, and the rule belongs here (research: `~/.claude/scratch/research/7746-float-drift.md`).

## Decision

`graph.test(pValues, { alpha })` gives `{ adjusted, rejected }`, both in the order of the weights.

- `adjusted` is what `adjust(pValues)` gives: graphicalMCP's `adjusted_p`, unrounded, capped at 1.
- `rejected[i]` is graphicalMCP's rule, `round(adjusted_p, 10) <= alpha`, on the adjusted p-value before the cap at 1, as graphicalMCP decides before it caps. So at alpha 1 an adjusted p-value of 2 before the cap is not rejected.
- The rounding is R's `round(x, 10)` of R 4.0.0 and later (src/nmath/fround.c), not `Math.round(x * 1e10) / 1e10`: of x · 10^10 rounded down and up, each divided by 10^10, the one nearer to x, and on a tie the one whose 10th decimal is even. The two differ on decimal ties at the 11th digit: the double 0.05000000005 rounds to 0.05 in R and to 0.0500000001 with `Math.round`.
- alpha is checked as graphicalMCP's `test_input_val` checks it: from 0 to 1, after the p-values. Out of range, or NaN, it throws `RangeError: Alpha is from 0 to 1, not 1.5`. It has no default.
- `MultipleTestCorrection` and `Holm` do not change. Holm needs no rule: each adjusted p-value is one product, and R's `p.adjust` and statsmodels' `multipletests` decide with no tolerance.

## Considered Options

- **A tolerance in the caller's comparison (`@zukhruf/evals`' `decide`).** It puts an arithmetic error of this procedure into a host, and every other caller of `GraphicalBonferroni` would meet the bug again.
- **Exact rational arithmetic in the sweep.** No leader does it. It would change the bits of the adjusted p-values that the goldens pin to graphicalMCP's, and it would still disagree with graphicalMCP's `rejected` within 5e-11 above alpha.
- **`Math.round(x * 1e10) / 1e10`.** It is not R's `round`, and it gives another decision on a decimal tie at the 11th digit just above alpha.
- **The closure test's `alpha + tol`.** `graph_test_shortcut`, which this class ports, has no `tol`.

## Consequences

- An adjusted p-value up to 5e-11 above alpha is rejected, as graphicalMCP rejects it. On the bootstrap grid of `@zukhruf/evals` (steps of 5e-4) no p-value lies in that band unless float error put it there.
- `@zukhruf/evals` reads `rejected` instead of comparing the adjusted p-values with alpha itself (#7746).
- ADR 0004's decision 1 and its first considered option are superseded in part; the rest of ADR 0004 stays true.

## Confirmation

- `src/fixtures/graphical-bonferroni/generate.R` records `$outputs$rejected` of `graph_test_shortcut` of graphicalMCP 0.3.1 (R 4.5.3) for each case at the case's alpha (graphicalMCP's default 0.025 unless the case names another): 98 cases. New cases: the #7746 family above at 0.05 (P2 adjusted 0.05000000000048254, rejected true), the Holm graph of 2 with an adjusted p-value of exactly 0.05, 0.0500000004 at 0.05 (not rejected; at 9 decimals it would be), the decimal ties 0.05000000005 at 0.05 and 0.025000000049999999 at 0.025 (rejected), and alpha 0 and 1. graphicalMCP's regression case was already a case; its `rejected` is now pinned too. `src/multiple-testing/graphical-bonferroni.golden.test.ts` asserts `test` against `{ adjusted, rejected }` for each case.
- `src/multiple-testing/graphical-bonferroni.test.ts`: each error of alpha, and the order of the checks.
- Each test was proven with the write-test skill's `mutate.mjs`: 10 mutations of `src/multiple-testing/graphical-bonferroni.ts`, all CAUGHT. They drop the rounding, round to 9 decimals, use `<` for `<=`, use `Math.round(x * 1e10) / 1e10`, flip the tie rule, decide on the capped value, drop the check of alpha, make its bounds open, check alpha before the p-values, and return the uncapped values.
- Sources: graphicalMCP 0.3.1 (CRAN): `R/graph_test_shortcut.R:162`, `R/graph_test_closure.R:313-326`, `R/test_power_input_val.R:81-83`, `tests/testthat/test-graph_test_shortcut.R:168-187`, `NEWS.md` of 0.3.1. R's `src/nmath/fround.c` (wch/r-source, read 2026-12-10), checked against R 4.5.3 by the decimal-tie goldens. gMCP 0.8-17 `R/gMCP.R:538`.
