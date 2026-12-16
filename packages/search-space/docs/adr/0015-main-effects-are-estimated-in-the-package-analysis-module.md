# Main effects are estimated in the package's analysis module

Status: Accepted 2026-12-17 (backlog #8819).

Decision-makers: Ezz (chose the package subpath, 2026-12-16).

Build note, 2026-12-17: four facts that the Decision did not state.

- A free factor declared with one level is left out of `factors`, with no error: it has no effect to estimate, and its one value is part of the branch's mean (a range always declares two values, since its low is below its high). A factor that declares two or more values but whose runs in a branch hold one is refused with `SearchSpaceError` ("… hold one value of "<factor>", so their effects cannot be separated from the mean; run at least two values of each factor."), not reported with an effect of 0: the sum coding of one value has no column, so the fit has no effect to give.
- Fewer runs than parameters throw `RangeError` ("… are fewer than its <p> parameters; … replicate the design …"), as n = p does: `LeastSquares` refuses fewer rows than columns before its QR, where ml-matrix's `QrDecomposition` threw a `TypeError`.
- The subpath also exports `Response<F>` (a configuration and its value) and `MainEffectsOptions` (`level`), the types of the signature, which API Extractor needs beside `Estimate` and `MainEffects`.
- The rank-deficiency message names the factors of the dependent columns only: QR finds a column dependent on the columns before it, so when "b" repeats "a", it names "b", "from the effects of the factors declared before them". Naming the partner too would need one more fit for each dependent column.

This record amends ADR 0012's sentence "Fitting the model is analysis, which the package does not do": the package now does one analysis, main effects, in its own module. It builds on ADR 0013.

## Context

A screening design (ADR 0013) is read by its main effects: how much each level moves the response from the branch's mean. The tools keep this analysis in the same package as the design, as its own module: FrF2 and DoE.base (`MEPlot`, `lm.design`), SALib (`analyze` beside `sample`), Optuna (`importance`), Ax (`analysis.marginal_effects`). The optimize skill compares each configuration with its baseline only, so it cannot read a screen.

## Decision

A subpath export `@zukhruf/search-space/analysis`:

```ts
mainEffects(space, responses, { level? }): MainEffects[]

responses: readonly { configuration: Configuration<F>; value: number }[]   // replicates: several entries per configuration
level: 0.95 by default                                                      // of each confidence interval

type Estimate = { estimate: number; standardError: number; interval: { low: number; high: number } };
type MainEffects = {
  branch: Record<string, Scalar>;            // the fixed levels of the branch (ADR 0013); {} for a flat space
  mean: Estimate;                            // the intercept
  factors: { name: string; levels: { value: Scalar; effect: Estimate }[] }[];
  residualDf: number;
};
```

- **Per branch.** Responses are grouped by branch; each branch gets its own model, since its factors differ (ADR 0002).
- **Coding.** Each free factor is coded by the values the responses hold, with sum (deviation) coding: Lᵢ − 1 columns, +1 for the level, −1 for the reference level, 0 otherwise. An effect is that level's departure from the branch mean; the reference level's effect is −Σ of the others, with SE √(s²·1ᵀCᵢ1). In a balanced OA it equals the level's mean minus the grand mean (Ax's marginal effect, in absolute form).
- **Fit.** Ordinary least squares from `@zukhruf/statistics` (below); interval = estimate ± t_{df, (1+level)/2}·SE.
- **Refusals.** A model matrix that is not of full rank throws `SearchSpaceError` naming the factors whose effects the runs cannot separate. A branch with no residual degrees of freedom (no replicate, saturated design) throws `RangeError`: "replicate the design". A response whose configuration is not in `space` throws as `space.configuration` does.

**`@zukhruf/statistics` gains `LeastSquares`** (generic OLS, statsmodels `OLS(method="qr")` as the reference): coefficients, standard errors, covariance (s²·R⁻¹R⁻ᵀ), residual df, rank. Its QR is ml-matrix 6.15.1's `QrDecomposition`, with the rank decided by numpy's tolerance (|Rᵢᵢ| ≤ max|R|·max(n, p)·ε), because ml-matrix's own `isFullRank` tests `=== 0` and accepted a rank-deficient matrix (probed). The t quantile comes from `@stdlib`, which statistics already uses.

## Considered options

- **The analysis in the optimize skill (compare.ts).** Rejected by Ezz (2026-12-16): the tools keep it with the design, and every host of the package would copy it.
- **All of it in `@zukhruf/statistics`.** Rejected: coding configurations by branch is knowledge of the search space; least squares is not, so it alone moves to statistics.
- **Treatment coding (R's default).** Rejected: an effect against an arbitrary reference level reads worse than a departure from the mean; Ax reports the latter.
- **Importance measures (fANOVA, PED-ANOVA, Sobol).** Not now: they read many runs of a sampler (#8824's domain), not a screen.
- **Our own Householder QR (~40 lines).** Rejected: ml-matrix is maintained and reproduced statsmodels to 6 decimals (probed); only its rank test needs our tolerance.
