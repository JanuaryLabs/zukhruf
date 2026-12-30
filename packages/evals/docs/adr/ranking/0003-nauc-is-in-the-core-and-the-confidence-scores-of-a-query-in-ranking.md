# nAUC is in the core, and the confidence scores of a query in ./ranking

Tests changed on 2026-12-30 (#11984): the test of the fixture is gone from `mteb.golden.test.ts`. The 9 retrieval cases, the collision and the 80 nAUC cases stay.

Status: Accepted 2026-12-01 (backlog #6830). Supersedes decision 9 of [ADR 0001](./0001-ranking-follows-pytrec-eval-per-query-and-the-run-takes-the-mean-of-the-queries.md) for nAUC.

Decision-makers: Ezz chose "Into evals core" on 2026-12-01; the session that ported it, on the homes of the helpers from what `@zukhruf/python` and `@zukhruf/statistics` hold.

MTEB reports, beside each ranked-list measure, its nAUC: the normalized area under the abstention curve of the measure (arXiv 2402.12997), with the confidence of each query taken three ways from the scores of its ranked list (`max`, `std`, `diff1`). ADR 0001 left nAUC in `@zukhruf/mteb` (`src/evaluators/retrieval-metrics.ts`), its one place then. `@zukhruf/mteb` leaves this repository (#6832), and the MTEB golden test of `./ranking` (`src/ranking/mteb.golden.test.ts`) reads MTEB's whole score dict, nAUC keys included, so nAUC needs a home here.

nAUC itself does not read a ranking: it reads one confidence and one metric for each instance, and the paper applies it to any task. The confidence scores do read one: they come from the scores of a ranked list.

## Decision

- `nauc(confidence, metrics)` is in the core of `@zukhruf/evals` (`src/scoring/nauc.ts`), beside `Bootstrap`: MTEB 2.26.28's `nauc` with its abstention rates 0.0 to 0.9 (`np.linspace(0, 1, 11)[:-1]`), the mean metric of each group of equal confidences (MTEB #5613), `sklearn.metrics.auc`, and NaN when the oracle curve is flat. It has no rates option: MTEB never passes others.
- `confidenceScores(scores)` is in `./ranking` (`src/ranking/confidence-scores.ts`): MTEB's `confidence_scores` of the scores of one query, in the order of the answer, since `numpy.std` sums them in that order.
- Each helper of the port goes to the package whose concept it is:
  - `floatRound` (CPython's `round()` of a float with no digits) to `@zukhruf/python`, beside `floatRepr` and `NeumaierSum`.
  - `addReduceat` (`numpy.add.reduceat` with NumPy's pairwise sum) to `@zukhruf/statistics`, beside `sum`, `mean` and `std`, on the same `@stdlib/blas-ext-base-gsumpw`.
  - `argsortStable`, `linspace` and `auc` stay private in `nauc.ts`: nAUC is their one caller, and neither package holds sorting, ranges or curves.
- `@zukhruf/mteb` keeps `evaluateAbstention` (the `nAUC_<metric>_<measure>` keys of its score dict) and `withoutFirstResult`, and imports `nauc` and `confidenceScores` from `@zukhruf/evals`.

## Considered Options

- **Keep nAUC in `@zukhruf/mteb`.** The MTEB golden test of `./ranking` could not check the nAUC keys of MTEB's score dict, and the port would leave with mteb.
- **nAUC in `./ranking`.** Its input is any metric of any instance, so a family would own a statistic of the core; `./classification` could not use it without importing another subpath.
- **The core for nAUC and `./ranking` for the confidence scores.** This option was selected.

## Consequences

- The golden test compares `nauc` and `confidenceScores` with MTEB 2.26.28 on two sets: the nAUC keys of the 10 retrieval cases of `src/ranking/fixtures/mteb/expected.json`, from the measures of `./ranking`, and 80 random lists with ties (`nauc-cases.json`, copied from mteb's fixture), both made by `generate.py` with MTEB's own functions.
- `@zukhruf/mteb` drops `src/dependencies/sklearn.ts`, `addReduceat`, `argsortStable`, `linspace`, `pythonRoundToInteger` and its dependency on `@stdlib/blas-ext-base-gsumpw`.
- The error of a metric list shorter than the confidences stays MTEB's port's: `Error('IndexError: index is out of bounds')`.

## Confirmation

- `src/ranking/mteb.golden.test.ts`: 91 tests (the 9 retrieval cases other than the float32 collision, the collision against its apart case, the fixture, and the 80 nAUC cases), each nAUC bit for bit; evals passes 790 of 790. `@zukhruf/mteb`'s own golden test of nAUC (44 cases and its 80 lists) passes through the moved code: mteb passes 331 of 331.
- `generate.py` gives the same nauc and confidence_scores on the 80 lists with numpy 2.5.5 as mteb's fixture holds from numpy 2.5.4, and the same bytes on a second run.
- Mutants of the port, each caught by the golden test: the group means replaced by the metrics (68 tests fail), `Math.round` for `floatRound` (12), the rates as `index / 10` (24), the flat curve from the last oracle value (82), a plain sum in `auc` (50), the confidences sorted upward (84), `diff1` reversed (15), `std` of the sorted scores (23).
- `addReduceat` has its own golden test in `@zukhruf/statistics` (`src/sum/add-reduceat.golden.test.ts`, NumPy 2.5.4, segments of 1 to 300 values): a plain sum of each segment fails 4 of its 5 cases. The nAUC cases do not tell the two sums apart.
