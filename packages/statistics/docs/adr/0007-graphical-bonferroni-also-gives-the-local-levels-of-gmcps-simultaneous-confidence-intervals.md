# GraphicalBonferroni also gives the local levels of gMCP's simultaneous confidence intervals

Status: Accepted 2026-12-15 (zukhruf #8363, capricious #8188). It extends [ADR 0005](./0005-graphical-bonferroni-also-gives-the-rejections-of-graphicalmcp-at-alpha.md) and supersedes nothing.

Decision-makers: Ezz, on the plan (step B of #8188: the leader is gMCP's `simConfint`); the zukhruf session of #8363, on the API and the fixture, from the evidence below.

A family tested with a graph decides each hypothesis by its adjusted p-value (ADR 0004, ADR 0005). A host that also shows an interval of each effect showed a plain 95% interval: `@zukhruf/evals` gave every verdict of a many-to-one family the percentile bootstrap interval at 0.025 and 0.975, whatever the graph decided. With several changes the printed interval and the verdict disagree, and a host read a non-inferiority rule from the interval that no correction had touched (capricious #8188, Meddit).

The leader is the compatible simultaneous confidence intervals of Strassburger and Bretz (2008), "Compatible simultaneous lower confidence bounds for the Holm procedure and other Bonferroni-based closed tests", Statistics in Medicine 27:4914-4927, doi:10.1002/sim.3338, as R's gMCP 0.8-17 builds them in `simConfint` (`R/graphMCP.R`):

```r
result <- gMCP(object, pvalues, alpha=alpha)
if (all(getRejected(result))) alpha <- getWeights(object)*alpha else alpha <- getWeights(result)*alpha
```

Each hypothesis j gets the local level α_j: alpha times its weight in the graph after the rejected hypotheses have left it, or in the first graph when every hypothesis is rejected. A hypothesis that is not rejected gets its marginal interval at α_j. A rejected one has its bound moved to the null value mu on its side: for a normal or t interval `lb <- ifelse(rejected, pmax(mu, lb), lb)`, which keeps a bound above mu when every hypothesis is rejected, and for an interval function `c(mu, Inf)` (or `c(-Inf, mu)`) whatever its level. The intervals are compatible with the test: no interval contradicts a decision. For these one-sided intervals the 2008 theorem proves that together they cover at 1 − alpha. graphicalMCP 0.3.1 has no simultaneous intervals.

## Decision

1. **`test(pValues, { alpha })` gives `{ adjusted, rejected, levels }`.** `levels[i]` is α_i of `simConfint`: alpha times the weight of hypothesis i in the graph that the sweep leaves after it deletes the rejected hypotheses, in the order it deleted them, with the update of Algorithm 1 that the sweep already uses. When every hypothesis is rejected, it is alpha times the first weights. A rejected hypothesis has left the graph, so its level is 0 unless all are rejected. `adjusted` and `rejected` do not change.
2. **The rejections are graphicalMCP's (ADR 0005), not gMCP's.** The levels go with the `rejected` of the same call, so a caller never reads a level of one decision beside another decision.
3. **`PercentileInterval#atAlpha(alpha)` gives the same quantile method at the level 1 − alpha**, alpha / 2 in each tail, as `scipy.stats.bootstrap` cuts its percentile interval of `confidence_level` 1 − alpha. It takes alpha, not the level, so alpha 0.05 gives the quantiles 0.025 and 0.975 to the last bit (1 − 0.95 is 0.050000000000000044 in doubles). A caller cuts the bootstrap distribution of a hypothesis at its level with it. It is a method of the class, not of `ConfidenceIntervalMethod`: only a percentile rule has an obvious form at another level, and a caller with another rule should not have to write one.
4. **The interval itself stays with the caller.** The level is a fact of the graph; the interval is of the caller's statistic (a normal interval, a bootstrap percentile interval) and of its sidedness. gMCP is one-sided; `@zukhruf/evals` makes a two-sided adaptation of its own, whose joint coverage the 2008 theorem does not prove (evals ADR 0019).

## Considered Options

- **gMCP's rejections.** gMCP rejects a p-value of 0 at a weight of 0 (p ≤ w · alpha), and it decides with the tolerance of `all.equal`, so it rejects 0.0500000004 at 0.05, where graphicalMCP does not. Levels of gMCP's rejections would disagree with `rejected` in those cases.
- **A separate `simultaneousLevels(pValues, { alpha })`.** It would sweep again, and a caller could pass another alpha to it than to `test`.
- **`atAlpha` on `ConfidenceIntervalMethod`.** Every implementation, the test doubles of `IidBootstrap` among them, would need a form at any level.

## Consequences

- `@zukhruf/evals` gives each tested verdict of a family a simultaneous interval (evals ADR 0019).
- A rejected hypothesis has level 0 unless all are rejected, so its compatible interval is bounded only on the side of its null value, as gMCP's `[mu, Inf)`: it says that the effect is beyond the null value and no more.
- The rejected hypotheses leave in the order of the sweep, and gMCP takes them in its own order; the order can move the last bits of a level. On the 98 cases of the fixture the levels are equal to the last bit.

## Confirmation

- `src/fixtures/graphical-bonferroni/generate.R` also writes `levels` for each of the 98 cases: `getWeights(gMCP(graph, p, alpha)) * alpha` of gMCP 0.8-17, or the first weights times alpha when every hypothesis is rejected (7 cases). In two cases gMCP rejects more than graphicalMCP ("evals: bootstrap p-values of 0 and 1", a p of 0 at weight 0; "alpha: 4e-10 above alpha", the tolerance of `all.equal`); there the level is of the graph that gMCP's own `rejectNode` makes from graphicalMCP's rejections, and the script stops when any other case disagrees. Command: `R_LIBS_USER=~/.local/share/R/library nix-shell -p R rPackages.gMCP --run 'Rscript packages/statistics/src/fixtures/graphical-bonferroni/generate.R'` (R 4.5.3, gMCP 0.8-17 from Nixpkgs, graphicalMCP 0.3.1 from the user library).
- `src/multiple-testing/graphical-bonferroni.golden.test.ts` asserts `levels` against the fixture for each case, to the last bit.
- `src/interval/percentile-interval.test.ts`: `atAlpha` reads the same quantile method at alpha / 2 and 1 − alpha / 2, alpha 0.05 gives the interval of 0.025 and 0.975 to the last bit, and an alpha out of 0 to 1 throws.
- Sources: Strassburger and Bretz (2008), Statistics in Medicine 27:4914-4927, doi:10.1002/sim.3338; gMCP 0.8-17 `R/graphMCP.R` (`simConfint`), read by the main session of #8188, and its `getWeights` and `rejectNode`, run with R 4.5.3 on 2026-12-15.
