# A response-surface design runs the corners, faces and centre of each range

Status: Accepted 2026-12-15 (backlog #8461).

Amended on 2026-12-17 (backlog #8819): the sentence "Fitting the model is analysis, which the package does not do" no longer holds for main effects. ADR 0015 adds `mainEffects` in the subpath `@zukhruf/search-space/analysis`. Fitting the quadratic model of a response surface is still not in the package.

Decision-makers: Ezz.

This record builds on ADR 0006, ADR 0007 and ADR 0010.

Build note, 2026-12-15: the Decision leaves one case open, and the build settles it. When the arithmetic middle of a finite range falls exactly between two steps, the design takes the step above, as `valueAt(Math.round((size − 1) / 2))` on the step index. A nearest-value search on the float middle can pick either step, because of float error: for 0.1 to 0.4 in steps of 0.1, it gives 0.2, while the index gives 0.3. The geometric middle of a log range still snaps to the nearest step. The face-centred design (k = 2 gives 9 points, k = 3 gives 15) and Box-Behnken (k = 3 gives 13) match pyDOE3 1.6.2 `ccdesign(k, face = "ccf")` and `bbdesign(3)` as sets, without pyDOE3's repeated centre points.

## Context

A numeric setting often has its best value inside its range, not at an edge. Examples are batch size, concurrency and a timeout. A response-surface design runs a few points per range: the corners, points on the faces or edges, and the centre. These points are enough to fit a quadratic model of the response and find its peak. The design is a plan, the package's own job (ADR 0006). Fitting the model is analysis, which the package does not do.

What the tools do (report `search-space-doe-designs`, Q4):

- **rsm `ccd(basis, n0 = 4, alpha = "orthogonal", inscribed = FALSE, …)`** and **pyDOE3 `ccdesign(n, center = (4, 4), alpha, face)`** build central composite designs. Each has a factorial cube, 2k star points and centre points. The star points sit at a distance alpha:
  - In the circumscribed form (CCC), they sit outside the cube.
  - In the inscribed form (CCI), the cube shrinks so the star points fit inside.
  - In the face-centred form (CCF), alpha is 1, so the star points sit on the faces.
  - CCC and CCI need 5 levels per factor. CCF needs 3 (pyDOE3 `doe_composite.py:24-70`).
- **pyDOE3 `bbdesign(n, center)`** builds a Box-Behnken design. For each pair of factors it takes the four ±1 combinations, with the other factors at their centre, and adds centre points. It needs at least 3 factors and 3 levels per factor.
- Both work on a coded −1/0/+1 scale. rsm maps natural units with coding formulas such as `x1 ~ (Temp − 150)/10` (`ccd.Rd:114-123`).

## Decision

`responseSurface(space, { design }): Configuration<F>[]` (`src/designs/response-surface.ts`), where `design` is `'face-centered'` or `'box-behnken'`.

- **Factors.** Only range factors (ADR 0007) take coded values: −1 is `low`, +1 is `high` and 0 is the middle. The middle is the arithmetic mean, or the geometric mean when `log` is set, because the range is coded on its own scale. For a stepped or integer range, each point snaps to the nearest legal value through `space.configuration(values)` (ADR 0007).
- **Other factors.** Every factor that is not a range (levels, and the factors they own) is crossed. The design runs once for each combination of those factors, over the range factors that exist in that combination, as `fractional` works per branch (ADR 0011).
- **`'face-centered'`** (CCF): the 2^k corners, the 2k face centres and one centre point. All points lie inside `[low, high]`.
- **`'box-behnken'`**: for each pair of range factors, the four combinations of ±1 with the other range factors at 0, plus one centre point. It needs at least 3 range factors in each combination, and throws `SearchSpaceError` otherwise.
- **One centre point.** rsm and pyDOE3 add 4 centre points by default (`n0 = 4`, `center = (4, 4)`) to estimate pure error. Here, repeats belong to `runs(…, { repeats })` (ADR 0010), and copies of one configuration would share one id (ADR 0005).
- **Distinct points.** After snapping, two points of a stepped range can fall on the same value. The design keeps one configuration per id.
- **Bans** (ADR 0008): the design drops a point that `contains` rejects, as `fractional` does.
- **No range factor** in a combination: `SearchSpaceError` names the combination.

## Considered options

- **Circumscribed and inscribed CCD.** Rejected for now. CCC puts its star points outside `[low, high]`, at values the author neither declared nor cited (ADR 0003). CCI needs 5 levels per factor and shrinks the corners away from the declared bounds. Each can be added later as another `design` value.
- **4 centre points, as rsm and pyDOE3 have.** Rejected. Copies are the job of `runs()`, and four identical configurations would break the rule of one id per configuration.
- **Coded values only, with the caller mapping them to natural units.** Rejected. The range already holds `low`, `high` and `log`, and configurations must be values of the space.
- **A port of pyDOE3's `ccdesign` and `bbdesign`.** Rejected. Both designs are a few lines of standard construction (Box & Wilson 1951; Box & Behnken 1960). The tests use pyDOE3's outputs as oracles instead.
