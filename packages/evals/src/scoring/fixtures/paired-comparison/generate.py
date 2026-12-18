# /// script
# requires-python = "==3.12.9"
# dependencies = ["numpy==2.5.4", "scipy==1.18.0"]
# ///
# Makes the fixture of paired-comparison.golden.test.ts with NumPy and SciPy:
# uv run --offline packages/evals/src/scoring/fixtures/paired-comparison/generate.py
#
# expected.json holds cases of two runs on the same tests. Each case has the
# adds of the baseline run and of the change run, in the order of the adds:
# [test id, {name: [part, whole]}, weight]. The baseline adds epoch by epoch,
# and the change adds in a shuffled order, so the join must follow the
# baseline. A scorecard without the name holds only "other". Each case also
# has the paired comparison of the README of @zukhruf/evals ("Compare two
# runs"), as this script computes it:
# - the mean of the epochs of each test: Ratio(sum parts / k, sum wholes / k);
# - the statistic: the ratio of sums of the change minus that of the baseline,
#   each ratio times its weight. The sums are the built-in sum() of CPython,
#   which Totals gives (RatioOfSums). A ratio of sums with no whole has no
#   value (None), so a statistic where either run has no whole has none;
# - the bootstrap resamples: numpy.random.default_rng(seed).integers(0, n, n)
#   for each resample, in the order of the baseline's first adds;
# - a bootstrap resample whose statistic has no value is left out, as R
#   boot's boot.ci keeps only the finite statistics (#6267), and "resamples"
#   counts the kept;
# - the interval: the 95% BCa interval of the kept statistics (ADR 0023): the
#   levels alpha_1 and alpha_2 of scipy 1.18.0's _bca_interval
#   (scipy/stats/_resampling.py), which reads the observed statistic and its
#   jackknife, the statistic with test i left out for each test in order (a
#   paired bootstrap resamples the indices of the tests), and
#   numpy.quantile(..., [alpha_1, alpha_2], method="linear") of the kept
#   statistics. When every kept statistic is the same, c, the interval is
#   [c, c], as BcaInterval of @zukhruf/statistics gives it where SciPy's
#   levels are NaN (statistics ADR 0010). Every case has a jackknife whose
#   statistics all have a value;
# - the permutation resamples, from the same generator after the bootstrap's
#   draws: rng.integers(0, 2) for each pair, in order, resample by resample,
#   where 1 swaps the baseline and the change of the pair. These are the draws
#   of PairedPermutation of @zukhruf/statistics, not scipy's, which draws
#   whole permutations. A resample whose statistic has no value is left out;
# - p: the two-sided p of scipy 1.18.0's permutation_test
#   (scipy/stats/_resampling.py, lines 2118-2150) on the kept statistics: 1
#   added to each count and to the divisor, since the resamples are drawn, a
#   tolerance gamma = |100 eps * observed|, and 2 times the smaller side,
#   capped at 1;
# - smallestP: the p of an observed statistic beyond every kept one, 2 / (kept
#   + 1), capped at 1, as PairedPermutation gives it for drawn resamples;
# - the result: inconclusive when p is above 0.05, else better or worse by the
#   sign of the observed statistic in the direction of the name (#6367);
# - the counts by the sign of (change value - baseline value), with the
#   direction;
# - means: the ratio of sums of each run, whose difference is the statistic;
# - effectSize: the statistic over the numpy.std with ddof=1 of the tests'
#   delta-method terms (Deng, Knoblich and Lu 2018, "Applying the Delta Method
#   in Metric Analytics"): for each run, with the part n and the whole d of each
#   test's unit (times its weight), R its ratio of sums and dbar = sum(d) / n
#   tests, a test's term is (n - R * d) / dbar, and the test's term is the
#   change's minus the baseline's. When every test has weight 1 and whole 1 it
#   is Sakai 2014's ES_paired (section 3.1.2; MLflow's effect_size). The
#   constant kind, with the statistic, when the terms are numpy.allclose to the
#   first, rtol=1e-9 and atol=1e-12, as MLflow reads a constant difference.
# Never edit expected.json by hand: run this script again.
import json
import platform
import sys
from pathlib import Path

import numpy as np
import scipy
from scipy.stats._resampling import _bca_interval

assert platform.python_version() == "3.12.9", platform.python_version()
assert np.__version__ == "2.5.4", np.__version__

HERE = Path(__file__).resolve().parent
N_RESAMPLES = 2000
EPS = sys.float_info.epsilon
data = np.random.default_rng(3870)


def value(part, whole):
    return 0.0 if whole == 0 else part / whole


def reduce(epochs, name):
    ratios = [scorecard.get(name, [0.0, 0.0]) for scorecard in epochs]
    k = len(ratios)
    return sum(part for part, _ in ratios) / k, sum(whole for _, whole in ratios) / k


# The value of a ratio of sums, and None when its whole is 0: a ratio of no
# whole has no value (#6267), where value() gives SOB's 0.
def ratio_of_sums(ratios):
    whole = sum(whole for _, whole in ratios)
    return None if whole == 0 else sum(part for part, _ in ratios) / whole


def statistic(pairs):
    change = ratio_of_sums([(part * weight, whole * weight) for _, (part, whole), weight in pairs])
    baseline = ratio_of_sums([(part * weight, whole * weight) for (part, whole), _, weight in pairs])
    return None if change is None or baseline is None else change - baseline


# The delta-method term of each pair: the change's (n - R * d) / dbar minus
# the baseline's, over the units (part * weight, whole * weight).
def linearized(pairs):
    def side(units):
        quotient = ratio_of_sums(units)
        average = sum(whole for _, whole in units) / len(units)
        return [(part - quotient * whole) / average for part, whole in units]

    change = side([(part * weight, whole * weight) for _, (part, whole), weight in pairs])
    baseline = side([(part * weight, whole * weight) for (part, whole), _, weight in pairs])
    return [c - b for c, b in zip(change, baseline)]


# The 95% BCa interval of the kept statistics: SciPy's levels, numpy's
# linear quantiles. _bca_interval reads the data as the indices of the tests,
# a paired bootstrap's one sample, and calls the statistic on rows of them.
def bca(pairs, distribution):
    if min(distribution) == max(distribution):
        return float(distribution[0]), float(distribution[0])

    def of(indices, axis=-1):
        rows = np.atleast_2d(indices)
        values = [statistic([pairs[int(index)] for index in row]) for row in rows]
        assert None not in values, "a jackknife statistic has no value"
        return np.array(values).reshape(np.shape(indices)[:-1])

    alpha_1, alpha_2, _ = _bca_interval(
        (np.arange(len(pairs)),), of, axis=-1, alpha=0.025,
        theta_hat_b=np.array(distribution), batch=None, xp=np,
    )
    low, high = np.quantile(
        np.array(distribution), [float(alpha_1), float(alpha_2)], method="linear",
    )
    return float(low), float(high)


def verdict(case, baseline_adds, change_adds, name, higher_is_better, seed):
    order = list(dict.fromkeys(test_id for test_id, _, _ in baseline_adds))
    weights = {test_id: weight for test_id, _, weight in baseline_adds}

    def epochs(adds):
        grouped = {}
        for test_id, scorecard, _ in adds:
            grouped.setdefault(test_id, []).append(scorecard)
        return grouped

    baseline, change = epochs(baseline_adds), epochs(change_adds)
    pairs = [(reduce(baseline[test_id], name), reduce(change[test_id], name), weights[test_id])
             for test_id in order]
    n = len(pairs)
    rng = np.random.default_rng(seed)
    distribution = []
    for _ in range(N_RESAMPLES):
        indices = rng.integers(0, n, n)
        drawn = statistic([pairs[int(index)] for index in indices])
        if drawn is not None:
            distribution.append(drawn)
    observed = statistic(pairs)
    low, high = bca(pairs, distribution)
    # Every case draws: 2^n swap patterns are more than N_RESAMPLES.
    assert 2 ** n > N_RESAMPLES, n
    null = []
    for _ in range(N_RESAMPLES):
        swaps = [int(rng.integers(0, 2)) for _ in pairs]
        drawn = statistic([(c, b, w) if swap else (b, c, w) for (b, c, w), swap in zip(pairs, swaps)])
        if drawn is not None:
            null.append(drawn)
    gamma = abs(EPS * 100 * observed)
    less = (sum(1 for item in null if item <= observed + gamma) + 1) / (len(null) + 1)
    greater = (sum(1 for item in null if item >= observed - gamma) + 1) / (len(null) + 1)
    p = min(min(less, greater) * 2, 1.0)
    direction = 1 if higher_is_better else -1
    differences = [value(*c) - value(*b) for b, c, _ in pairs]
    signs = [difference * direction for difference in differences]
    terms = linearized(pairs)
    if np.allclose(terms, terms[0], rtol=1e-9, atol=1e-12):
        effect_size = {"kind": "constant", "difference": observed}
    else:
        effect_size = {"kind": "standardized", "value": float(observed / np.std(terms, ddof=1))}
    return {
        "case": case,
        "name": name,
        "higherIsBetter": higher_is_better,
        "seed": seed,
        "nResamples": N_RESAMPLES,
        "baseline": baseline_adds,
        "change": change_adds,
        "verdict": {
            "name": name,
            "result": "inconclusive" if p > 0.05 else "better" if observed * direction > 0 else "worse",
            "difference": {"observed": observed, "low": low, "high": high},
            "p": p,
            "smallestP": min(2 / (len(null) + 1), 1.0),
            "resamples": len(distribution),
            "nResamples": N_RESAMPLES,
            "means": {
                "baseline": ratio_of_sums([(part * weight, whole * weight) for (part, whole), _, weight in pairs]),
                "change": ratio_of_sums([(part * weight, whole * weight) for _, (part, whole), weight in pairs]),
            },
            "effectSize": effect_size,
            "improvements": sum(1 for sign in signs if sign > 0),
            "regressions": sum(1 for sign in signs if sign < 0),
            "ties": sum(1 for sign in signs if sign == 0),
            "tests": n,
        },
    }


def adds(tests, epochs, scorecard, weight):
    # Epoch by epoch, as a harness that runs its tests k times adds them.
    return [[test_id, scorecard(test_id, epoch), weight(test_id)]
            for epoch in range(epochs) for test_id in tests]


def shuffled(items):
    return [items[int(index)] for index in data.permutation(len(items))]


cases = []

# Page kinds: 121 pages, 3 epochs, each epoch right (1) or wrong (0).
pages = [f"page-{index}" for index in range(121)]
right = {"baseline": 0.92, "change": 0.97}
kinds = {run: {(page, epoch): float(data.random() < chance) for page in pages for epoch in range(3)}
         for run, chance in right.items()}
cases.append(verdict(
    "page kinds: 121 pages, 3 epochs of 0/1, weight 1",
    adds(pages, 3, lambda page, epoch: {"kind": [kinds["baseline"][page, epoch], 1.0]}, lambda _: 1.0),
    shuffled(adds(pages, 3, lambda page, epoch: {"kind": [kinds["change"][page, epoch], 1.0]}, lambda _: 1.0)),
    "kind", True, 31957,
))

# Recall: wholes from 0 to 6, weights other than 1, some scorecards without
# the name.
records = [f"record-{index}" for index in range(80)]
expected = {record: float(data.integers(0, 7)) for record in records}
weight = {record: float(data.choice([0.5, 1.0, 2.0, 3.0])) for record in records}


def recall(chance):
    def scorecard(record, _):
        if data.random() < 0.1:
            return {"other": [1.0, 1.0]}
        whole = expected[record]
        return {"recall": [float(data.binomial(int(whole), chance)), whole]}
    return scorecard


cases.append(verdict(
    "recall: wholes from 0 to 6, weights 0.5 to 3, scorecards without the name",
    adds(records, 1, recall(0.8), weight.get),
    shuffled(adds(records, 1, recall(0.6), weight.get)),
    "recall", True, 3870,
))

# Brier: lower is better, 3 epochs, float weights.
items = [f"item-{index}" for index in range(60)]
float_weight = {item: float(data.random() * 2 + 0.1) for item in items}


def brier(scale):
    return lambda _, __: {"brier": [float(data.random() ** 2 * scale), 1.0]}


cases.append(verdict(
    "brier: lower is better, 3 epochs, float weights",
    adds(items, 3, brier(0.5), float_weight.get),
    shuffled(adds(items, 3, brier(0.3), float_weight.get)),
    "brier", False, 2024,
))

# A change that is the baseline with 2 pages right and 3 pages wrong that the
# baseline had the other way: inconclusive.
close = {page: float(data.random() < 0.9) for page in pages}
order = shuffled(pages)
flipped = {*[page for page in order if close[page] == 0.0][:2], *[page for page in order if close[page] == 1.0][:3]}
cases.append(verdict(
    "page kinds: 5 pages of 121 change, 1 epoch",
    adds(pages, 1, lambda page, _: {"kind": [close[page], 1.0]}, lambda _: 1.0),
    shuffled(adds(pages, 1, lambda page, _: {"kind": [1.0 - close[page] if page in flipped else close[page], 1.0]},
                  lambda _: 1.0)),
    "kind", True, 7,
))

# Brier again, with a change that is worse: lower is better, so a difference
# above 0 is worse.
cases.append(verdict(
    "brier: lower is better and the change is worse, 1 epoch",
    adds(items, 1, brier(0.1), float_weight.get),
    shuffled(adds(items, 1, brier(0.6), float_weight.get)),
    "brier", False, 99,
))

# A change with the answers of the baseline: each difference is 0, so each
# resample of either kind gives 0, and p is 1: inconclusive.
same = {page: float(data.random() < 0.9) for page in pages}
cases.append(verdict(
    "page kinds: the change has the answers of the baseline",
    adds(pages, 1, lambda page, _: {"kind": [same[page], 1.0]}, lambda _: 1.0),
    shuffled(adds(pages, 1, lambda page, _: {"kind": [same[page], 1.0]}, lambda _: 1.0)),
    "kind", True, 5,
))

generator = f"generate.py: numpy {np.__version__}, scipy {scipy.__version__}, CPython {platform.python_version()}"
(HERE / "expected.json").write_text(
    json.dumps({"generator": generator, "cases": cases}) + "\n", encoding="utf-8",
)
for case in cases:
    print(case["case"], {key: value for key, value in case["verdict"].items()}, file=sys.stderr)
