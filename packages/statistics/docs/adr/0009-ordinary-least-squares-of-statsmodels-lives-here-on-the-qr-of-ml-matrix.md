# Ordinary least squares of statsmodels lives here, on the QR of ml-matrix with the rank tolerance of NumPy

Status: Accepted 2026-12-17 (backlog #8819): Ezz approved the API of search-space ADR 0015, which places this fit here.

Amended on 2026-12-17 (250c8630): fewer rows than columns no longer reach the QR. ml-matrix's `QrDecomposition` gives no R there and threw a `TypeError` from `upperTriangularMatrix`, so `LeastSquares` now refuses n < p with `RangeError` before the QR. Decision 3's "(fewer rows than columns included)" and the Confirmation's "for fewer rows than columns" under `RankDeficientError` describe the first build; `least-squares.test.ts` now asserts the `RangeError` for 3 rows of 5 columns.

Decision-makers: Ezz, on the draft of `@zukhruf/search-space` ADR 0015 (main effects are estimated in the package's analysis module, and the least squares fit lives in `@zukhruf/statistics`, on ml-matrix's QR with NumPy's rank tolerance); the implementer session of #8819, on the API and the refusals, from the evidence below.

A screening design of `@zukhruf/search-space` is read by its main effects: how much each level moves the response from the mean of its branch. The fit under the main effects is ordinary least squares. Coding configurations by branch is knowledge of the search space, but least squares is not, so the fit lives here, beside the other statistics of statsmodels (ADR 0003). The reference is statsmodels 0.15.0 `OLS(y, x).fit(method="qr")`: x = QR, β = solve(R, Qᵀy), df_resid = n − rank, the scale s² = SSR / df_resid, the covariance s²·(xᵀx)⁻¹ = s²·R⁻¹R⁻ᵀ, and each standard error the square root of a diagonal entry of the covariance.

## Decision

`new LeastSquares(x, y)` fits y on the columns of x. x holds the intercept column itself, as statsmodels' `exog` does.

1. **The QR is ml-matrix's `QrDecomposition` (6.15.1, the latest stable).** Its Householder QR and LAPACK's add in another order, so the values agree with statsmodels within a relative 1e-9, not to the last bit. On the three golden cases the largest relative difference is 2.9e-11.
2. **The rank is decided by NumPy's tolerance on the diagonal of R.** Column j is dependent when |Rⱼⱼ| ≤ max |Rᵢᵢ| · max(n, p) · ε, the tolerance of `numpy.linalg.matrix_rank` with the diagonal of R in place of the singular values. ml-matrix's own `isFullRank` tests each entry `=== 0`, so it takes the column 0.1 + 0.2a, whose |R₂₂| is 6.2e-17, as independent. |Rⱼⱼ| is the distance of column j from the span of the columns before it, so the same test names each dependent column at no extra cost.
3. **A fit always has standard errors.** The fields `coefficients`, `standardErrors`, `covariance`, `residualDf` and `scale` exist together, so no fit holds coefficients with filler standard errors:
   - x of rank below p (fewer rows than columns included) throws `RankDeficientError`, a `RangeError` with the `rank` and the `dependentColumns`, numbered from 0. A caller names from them what its data cannot separate, as R's `alias()` names the aliased terms of `lm`.
   - n = p leaves no residual degrees of freedom, so it throws `RangeError`. statsmodels gives the coefficients there with NaN standard errors.
4. **The interval is the t interval of statsmodels' `conf_int`.** `intervals(level)` gives estimate ± t · standard error for each coefficient, with t the 1 − (1 − level) / 2 quantile of Student's t with `residualDf`, as `conf_int(alpha=1 − level)`. `interval(estimate, standardError, level)` gives the same interval for an estimate the caller derives from the fit, such as the effect of the reference level of a factor in sum coding, −Σ of its other coefficients, whose standard error is read from the covariance. The quantile is `@stdlib/stats-base-dists-t-quantile` 0.2.3, the latest stable; this package already reads `@stdlib` for its pairwise sum. Both return the package's `ConfidenceInterval`.

## Considered Options

- **A result that holds the coefficients without standard errors when n = p** (a discriminated union, as statsmodels returns NaN there). No consumer reads coefficients without standard errors: search-space refuses a branch with no residual df ("replicate the design"). The package refuses input it cannot serve with a `RangeError`, as `PairedPermutation.test` refuses fewer than two pairs.
- **ml-matrix's `isFullRank`.** It accepted a rank-deficient matrix in the probe of item 2.
- **A Householder QR of our own (about 40 lines).** ml-matrix is maintained and reproduced statsmodels to 6 decimals in the research probe, and within 1e-9 in the golden test. Only its rank test needed our tolerance.
- **statsmodels' default `method="pinv"`.** The pseudo-inverse gives a minimum-norm solution for a rank-deficient x without an error. A screen whose runs cannot separate two factors must say so.
- **A plain `RangeError` for a rank-deficient x.** The caller then needs the dependent columns from the message text. The subclass carries them as data and is still a `RangeError`, as the other errors of the package are.
- **A `rank` field on the fit.** A fit exists only at full rank, so the rank is always the number of columns.

## Consequences

- `@zukhruf/search-space`'s analysis module fits each branch with `LeastSquares`, maps a `RankDeficientError` to the factors of its dependent columns, and gives each reference level its interval through `interval`.
- The package depends on ml-matrix 6.15.1 and on `@stdlib/stats-base-dists-t-quantile` 0.2.3.
- `LeastSquares` is the first result of this package that is not to the last bit of its reference by construction. The README says so.

## Confirmation

- `src/fixtures/least-squares/generate.py` records statsmodels 0.15.0 (NumPy 2.5.4, CPython 3.12.9) `OLS(y, x).fit(method="qr")` for three cases: a random design with two continuous columns, a 3 × 2 factorial with two replicates in sum coding, and an unbalanced design in sum coding with an offset of 1e6. It records params, bse, df_resid, scale, `cov_params()` and `conf_int` at the levels 0.95 and 0.9. `src/least-squares/least-squares.golden.test.ts` asserts each value within a relative 1e-9.
- `src/least-squares/least-squares.test.ts` asserts the mean and its standard error for an intercept alone, `RankDeficientError` for an exact sum column, for the column 0.1 + 0.2a that ml-matrix's `isFullRank` accepts, for a sum-coded factor that repeats another (columns 3 and 4), and for fewer rows than columns, the `RangeError` for n = p and for each input out of range, and the interval at the levels 0.95 and 0.9 against `scipy.stats.t.ppf` of SciPy 1.18.1.
- Sources: statsmodels 0.15.0 `statsmodels/regression/linear_model.py` (`RegressionModel.fit`, `method="qr"`); NumPy `numpy.linalg.matrix_rank` (its default tolerance); ml-matrix 6.15.1 `src/dc/qr.js` (`isFullRank`).
