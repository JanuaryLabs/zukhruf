# A screening design is a balanced strength-2 array, built by search in each branch

Status: Accepted 2026-12-17 (backlog #8819).

Amended on 2026-12-17 (report `search-space-screening-bans`): the leaders' rule replaces the N-growth rule for bans, in the Decision's **Bans** bullet, the first two bullets of the first build note and the retries note's sentence on a first design that fails. No optimal-design tool grows N under restrictions: JMP Custom Design takes N from Minimum, Default or the user and runs coordinate exchange inside the constraints; SAS PROC OPTEX defaults to p + 10 and %MktEx requires `n=`; R AlgDesign `optFederov` defaults to p + 5. Each gives up balance, not N. A model that the restrictions make singular stops AlgDesign ("Singular design."), keeps %MktEx from output, and makes JMP's guide tell the user to remove the term. Growing N cannot fix a rank deficit that bans cause, the grid-minus-banned fallback returned rank-deficient designs with no error, and the growth took 35 s at 2⁸ for one such ban. The rule now:

- **Estimability first, in each branch.** The factors that share a ban form a component (union-find). The rank of a component's sum-coded columns comes from rows of its own grid that no ban matches, fed one at a time to an exact fraction-free elimination on `bigint`, which stops at full rank. The rows come from a depth-first walk of the component's grid that leaves a branch as soon as a ban matches its levels so far, so the grid is never held: first the first and the last row in grid order with each level of each column, then, only when those fall short, every row in grid order until full rank or the end of the grid. The model rank on every row the bans allow is 1 + Σ(rankᶜ − 1), the most any design reaches at any N, since p independent rows plus any others have rank p. A short rank throws `SearchSpaceError`: `The bans "<source>", … leave the main effects of "<factor>", … inestimable: only <r> of the <p> parameters can be estimated on the rows they allow, at any run size.` It names the factors whose own columns, left out, lower the rank by less than their L − 1, and only the bans that name them. A component with no allowed row leaves its branch out of the design, as a ban on fixed factors alone does, since no configuration of that branch is legal. A ban on one level of one factor always leaves that factor inestimable, so after the check every ban names two free factors at least.
- **A bound on the walk.** The walks of one component place at most 65,536 levels (2¹⁶). A component they do not settle within it throws `SearchSpaceError`: `Too many factors are tied together by bans to check that their main effects can be estimated: the bans "<source>", … join "<factor>", …, and 65,536 levels placed in a walk of their grid reached <r> of their <p> parameters.` Measured on Node 26.14 (report `search-space-screening`, finding 1): the old check listed each component's whole grid, and 24 two-level factors chained by 23 pair bans (`f_i_0` with `f_{i+1}_0`) aborted with heap out of memory after 16 s and 4.3 GB. Walking in grid order alone, a chained 6⁸ took 5.5 s and 10⁸ took 15 s to reach a bound of 2²⁰, and 6⁸ was refused, because the first column changes only after its first level's whole subtree; the first and last rows reach full rank at once for every chain probed, and the whole design then takes 0.42 s for the chained 2²⁴ (N 28), 0.50 s for 2²⁸, 0.61 s for 2⁴⁰, 0.44 s for 6⁸, 0.38 s for 6¹², 0.55 s for 3²⁰ and 0.68 s for 10⁸. The bound is reached only when the rank is short on a grid too large to walk: the chained 2²⁴, 6⁸, 6¹² and 10⁸ with one more ban that makes the first two factors mirror each other throw after 0.08, 0.30, 0.39 and 0.60 s; at 2²⁰ the 10⁸ case took 16 s, so 2¹⁶ keeps the refusal under a second.
- **N stays fixed** at `runs` or the run-size rule. Xu's search runs first, as before, with badness 0 and the retries. When it finds no balanced array with no banned row and full rank, the design is a D-optimal pick of N rows the bans allow: Fedorov's exchange (as `optFederov`) that maximises det(XᵀX), started from p linearly independent rows as `optFederov`'s nullify picks them (the first row drawn with `random`, each next the row longest outside the span of those before it) and N − p rows drawn; 5 starts (`optFederov`'s nRepeats), at most 100 exchanges each (its maxIteration), the design of largest determinant kept. Rows may repeat, as in Fedorov's exact designs. The rows come in grid order.
- **Candidates.** The allowed rows are the product of each component's allowed rows. When that product holds at most 4,096 rows, every one is a candidate. Above that, the candidates are a base row (the first row of each component's basis, the rows that raised its rank), the base row changed in one component at a time to each other row of that component's basis, which together have rank p, so the pick is never singular, and up to 4,096 rows drawn with `random`, one allowed row of each component at a time. A component of at most 4,096 allowed rows draws from its list; a larger one draws by rejection one column at a time, each level among those that complete no ban with the levels before it, a row with a column whose every level completes a ban drawn again, at most 4,096 times. No list of a component above 4,096 rows is held, and the branch's grid is never walked. Measured, one ban on two factors: 2⁷ (N 8, all 96 allowed rows) 4 to 13 ms, 2¹⁴ (N 16, drawn) 67 to 166 ms, 2²⁰ (N 24, drawn) 160 to 196 ms; 4¹6¹2¹¹ with a three-factor and a two-factor ban (N 24, drawn) 275 to 280 ms; 3⁶ with two bans (N 18, all rows) 29 to 39 ms.
- **Balance is given up** under such bans: the level counts are what D-optimality gives, as in JMP and `optFederov`. The function returns only the configurations, so it reports no D-efficiency.

Decision-makers: Ezz.

This record builds on ADR 0002, ADR 0006, ADR 0008 and ADR 0011. It amends ADR 0011's rejected option "an orthogonal-array catalog": this design searches for its array, so it needs no catalog.

Build note, 2026-12-17, the random columns (backlog #8465): each random balanced column is the levels 0 1 … repeated, in the order of `random.permutation(N)`, the method the package's `Random` gains, instead of the package's own Fisher-Yates through `random.integers`. The same seed gives another design than before. Measured again on seeds 0 to 39 with it: OA(9,3⁴), OA(12,2¹¹), OA(8,2⁷), OA(18,3⁷2¹), OA(18,6¹3⁶) and OA(20,5¹2⁸) reached 40/40, with a slowest design of 2 to 50 ms; OA(24,4¹6¹2¹¹) reached 39/40, median 50 ms, slowest 522 ms, on a shared machine.

Build note, 2026-12-17: four facts that the Decision did not state.

- A column for which no restart passes the rank check grows N by one LCM(Lᵢ) step, as a ban does.
- A ban on one free factor matches a row of every balanced column at every N, so the branch goes to its grid less its banned rows at once, the result the growth would reach.
- A space with branches that is given `runs` throws `RangeError`, as a `runs` that breaks the rule does.
- One search of the whole design, at 100 restarts per column, reached an OA for these of seeds 0 to 39: OA(9,3⁴) 40, OA(12,2¹¹) 37, OA(8,2⁷) 40, OA(18,3⁷2¹) 35, OA(18,6¹3⁶) 7, OA(20,5¹2⁸) 12 and OA(24,6¹4¹2¹¹) 4; every other design was balanced and of full rank at that N. Lekivetz's Table 4.1 gives the expected time to an OA over repeated tries.

Build note, 2026-12-17, whole-design retries (Xu 2002; Lekivetz 2006, p. 45): at a run size whose every pair's product of level counts divides N (an OA is possible), the whole design is searched again, and the design of lowest J2 is kept. The retries stop at the first design that reaches J2's lower bound (an exact OA), after 100 designs, or once the interchange sweeps have compared 50 million row pairs, whichever comes first. The pair count is the work budget: it is counted the same on every machine, so the same seed still gives the same design. At an N that cannot hold an OA there is one design, as before. When the first design fails (a ban, or the rank check), N grows after that one design, as before, so bans grow N exactly as they did. Measured on seeds 0 to 39, on a shared machine at load 60 to 90:

| space (N)    | OA, one design | OA, retries | median, one → retries | slowest, one → retries |
| ------------ | -------------- | ----------- | --------------------- | ---------------------- |
| 6¹3⁶ (18)    | 7/40           | 40/40       | 4 → 19 ms             | 10 → 106 ms            |
| 5¹2⁸ (20)    | 12/40          | 40/40       | 3 → 5 ms              | 5 → 28 ms              |
| 4¹6¹2¹¹ (24) | 4/40           | 40/40       | 10 → 84 ms            | 13 → 344 ms            |
| 3⁷2¹ (18)    | 35/40          | 40/40       | 1 → 1 ms              | 5 → 10 ms              |
| 2¹¹ (12)     | 37/40          | 40/40       | 0 → 0 ms              | 5 → 5 ms               |

The curve for 4¹6¹2¹¹, the slowest to reach its OA (about one design in ten): 10 designs gave 25/40, 20 gave 36/40, 30 gave 38/40 and 50 gave 40/40. A pair budget of 10, 20 and 30 million gave 30/40, 38/40 and 40/40; 50 million leaves a margin over 30 for seeds beyond these 40. The budget is what a space pays when an OA is possible but the search does not reach one: 2³⁰ (N 32), 3²⁰ (N 45) and 4¹⁰ (N 32) reached none in 40 seeds and now take a median of 0.6 to 0.8 s (one design took 0.03 to 0.13 s), and OA(28,2²⁷) is still not reached (0 of 5 seeds, 0.7 s each). Spaces whose N cannot hold an OA, such as 6² (12), 5¹4¹3¹2¹ (60) and 7¹3⁵ (21), take one design and keep their time.

## Context

The first question of an experiment is "which factors change the response at all?". Design of experiments answers it with a **main-effects screening design**: few runs, in which each level of each factor appears equally often (balance) and each pair of factors is crossed evenly (strength 2), so the effect of each factor can be read on its own. The optimize skill answers it today with one-factor-at-a-time from a baseline, which `docs/design-of-experiments.md` calls a mistake.

What the tools do (reports `search-space-screening`, `search-space-screening-algorithm`):

- JMP's main-effects screening design builds "an orthogonal array of strength two" by search: it adds one random balanced column at a time and interchanges levels inside it to lower a chi-square measure (Lekivetz et al. 2015). The run count is Minimum or Default.
- Xu 2002 (Technometrics 44) is that search with the J2 criterion: J2 = Σ_{i<j} δᵢⱼ², where δᵢⱼ counts the columns in which rows i and j match. J2 has a closed-form lower bound, reached exactly when the array is an orthogonal array (OA) of strength 2. For balanced columns J2 and JMP's chi-square are equivalent.
- DoE.base `oa.design` picks from Kuhfeld's catalog; its `oa_feasible` gives the run-size conditions.
- With only two-level factors the result is a Plackett-Burman design: N is the smallest multiple of 4 at least k + 1.
- `fractional` (GSD) and `coveringArray` cannot fill this role: at screening sizes they are correlated or cannot estimate every main effect (probed).

## Decision

`screening(space, { random, runs? }): Configuration<F>[]` (`src/designs/screening.ts`).

- **Branches.** The design is built in each branch of `branches(space.factors, 'owners')` (ADR 0011's branch), in grid order; a branch with no free factor gives its one configuration.
- **Factors.** A factor of levels takes its levels. A range takes two levels, `low` and `high`, as a two-level factor does in JMP's screening; a continuous range is allowed, since only its bounds are used.
- **Run size N** of a branch with level counts L₁..Lₖ:
  - N_min = 1 + Σ(Lᵢ − 1), the number of main-effect parameters.
  - N is the smallest multiple of LCM(Lᵢ·Lⱼ over every pair) that is at least N_min, the condition an OA needs; when that is more than twice N_min, N is the smallest multiple of LCM(Lᵢ) that is at least N_min, and the array is nearly orthogonal.
  - `runs` overrides N for a flat space; it must be a multiple of LCM(Lᵢ) and at least N_min, else `RangeError`. A space with branches refuses `runs` (each branch has its own N).
- **Search (Xu 2002).** Columns in decreasing level count; the first two columns fixed as Xu gives them; each next column is a random balanced column improved by the pairwise interchange with the largest J2 reduction, until J2 reaches its lower bound or no interchange lowers it; 100 restarts per column, the best kept. All randomness comes from `random` (the package's `Random`), so the same space and seed give the same design.
- **Bans (ADR 0008).** The search minimizes (badness, J2) in that order, as SAS MktEx does: badness counts rows that match a ban whose factors are all in the columns placed so far. A column is accepted only with badness 0. When no restart reaches 0, N grows by one LCM(Lᵢ) step; at the branch's grid size the design is the branch's grid minus its banned rows, as `fractional` takes a small branch whole.
- **Rank.** A design is accepted only when its sum-coded model matrix has full rank (1 + Σ(Lᵢ − 1)); a nearly orthogonal array can be rank-deficient (probed). A rejected design counts as a failed restart.
- **Order.** Branches in grid order, then rows in array order.

## Considered options

- **An OA catalog (DoE.base, Taguchi tables).** Rejected again: most mixed level counts have no catalog entry (ADR 0011), and a search covers them.
- **Plackett-Burman and definitive screening as separate functions.** Rejected: Plackett-Burman is this design when every factor has two levels; definitive screening fits only numeric ranges (kept as #8829).
- **Morris elementary effects.** Rejected: continuous inputs only, no bans, 5-10x the runs (#8830).
- **`coveringArray(space, { strength: 2 })` as the screen.** Rejected: it covers pairs but is not balanced and cannot estimate all main effects at k = 5, 6, 8 (probed).
- **JMP's Minimum/Default run options.** Rejected for now: one rule plus an explicit `runs` covers both; JMP's Default heuristic is not published.

## Consequences

- Tests: Lekivetz Table 4.1 arrays as oracles (OA(9,3⁴), OA(12,2¹¹), OA(18,3⁷2¹), OA(18,6¹3⁶), OA(20,5¹2⁸), OA(24,…)), checked by pair counts and OApackage's A2; balance; full rank; same seed, same design; bans never in the output.
- N = 28 two-level (OA(28,2²⁷)) is not always reached at 100 restarts (probed 0 of 3); the design then returns a nearly orthogonal array at that N, still balanced and of full rank.
