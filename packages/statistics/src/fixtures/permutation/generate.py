# /// script
# requires-python = "==3.12.9"
# dependencies = ["scipy==1.18.0", "numpy==2.5.5"]
# ///
# Makes the fixture of paired-permutation.golden.test.ts: the statistic,
# pvalue and null_distribution of scipy.stats.permutation_test((x, y),
# statistic, permutation_type="samples", alternative="two-sided",
# n_resamples=n_resamples, vectorized=False) for each case. Each case has
# 2^n <= n_resamples, so scipy takes every swap pattern and draws nothing:
# the result does not depend on a random generator. The cases cover 2 pairs,
# 2^n equal to n_resamples, a p above 1 before the clip, the most extreme
# observed value, null values a few ulps from the observed one that scipy
# counts as equal to it, a ratio of sums, 10 pairs, and a null distribution
# whose smallest p is at its lowest value, not its highest. smallestP is not an
# attribute of scipy's result: it is the pvalue scipy gives the most extreme
# arrangement of the pairs, the pattern of the highest or the lowest value of
# the null distribution, whichever p is smaller. Never edit expected.json by
# hand: run this script again.
# uv run packages/statistics/src/fixtures/permutation/generate.py
import itertools
import json
import pathlib
import sys

import numpy
import scipy
from scipy.stats import permutation_test

STATISTICS = {
    "mean(x) - mean(y)": lambda x, y: float(numpy.mean(x) - numpy.mean(y)),
    "sum(x) / sum(y)": lambda x, y: float(numpy.sum(x) / numpy.sum(y)),
    "max(x) - min(y)": lambda x, y: float(numpy.max(x) - numpy.min(y)),
}

CASES = [
    ("2 pairs", "mean(x) - mean(y)", 9999, [0.4, 0.9], [0.1, 0.7]),
    (
        "2^n equals n_resamples",
        "mean(x) - mean(y)",
        16,
        [0.62, 0.35, 0.81, 0.47],
        [0.55, 0.41, 0.6, 0.12],
    ),
    ("every pair equal", "mean(x) - mean(y)", 9999, [0.3, 0.5, 0.2], [0.3, 0.5, 0.2]),
    (
        "the most extreme value",
        "mean(x) - mean(y)",
        9999,
        [0.9, 0.8, 0.95, 0.7, 0.85, 0.75],
        [0.1, 0.2, 0.15, 0.3, 0.05, 0.25],
    ),
    (
        "null values a few ulps from the observed one",
        "mean(x) - mean(y)",
        9999,
        [0.1, 0.1, 0.1, 0.2],
        [0.1, 0.2, 0.3, 0.1],
    ),
    (
        "a ratio of sums",
        "sum(x) / sum(y)",
        9999,
        [3.0, 1.0, 4.0, 1.0, 5.0],
        [2.0, 7.0, 1.0, 8.0, 2.0],
    ),
    (
        "10 pairs",
        "mean(x) - mean(y)",
        9999,
        [0.71, 0.33, 0.58, 0.92, 0.14, 0.66, 0.49, 0.87, 0.25, 0.6],
        [0.52, 0.41, 0.5, 0.73, 0.2, 0.61, 0.38, 0.9, 0.11, 0.47],
    ),
    # A null distribution whose highest value comes 4 times and whose lowest
    # comes once, [3, -1, 3, 1, 3, 1, 3, 1]: the smallest p is at the lowest.
    ("the smallest p at the lowest value", "max(x) - min(y)", 9999, [1.0, 1.0, 3.0], [2.0, 2.0, 0.0]),
]


def test(statistic, n_resamples, x, y):
    result = permutation_test(
        (x, y),
        STATISTICS[statistic],
        permutation_type="samples",
        alternative="two-sided",
        n_resamples=n_resamples,
        vectorized=False,
    )
    assert len(result.null_distribution) == 2 ** len(x), "not an exact test"
    return result


def smallest_p(statistic, n_resamples, x, y, null_distribution):
    patterns = list(itertools.product([False, True], repeat=len(x)))
    p = []
    for at in (numpy.argmax(null_distribution), numpy.argmin(null_distribution)):
        swapped = patterns[at]
        arranged_x = [b if s else a for a, b, s in zip(x, y, swapped)]
        arranged_y = [a if s else b for a, b, s in zip(x, y, swapped)]
        p.append(float(test(statistic, n_resamples, arranged_x, arranged_y).pvalue))
    return min(p)


# The tolerance case is a case only while scipy's comparison without the
# tolerance gives another p.
tolerance = test(*CASES[4][1:])
naive = min(
    min(
        numpy.count_nonzero(tolerance.null_distribution <= tolerance.statistic),
        numpy.count_nonzero(tolerance.null_distribution >= tolerance.statistic),
    )
    * 2
    / len(tolerance.null_distribution),
    1.0,
)
assert naive != tolerance.pvalue, "the tolerance changes no count"

out = pathlib.Path(__file__).with_name("expected.json")
cases = []
for case, statistic, n_resamples, x, y in CASES:
    result = test(statistic, n_resamples, x, y)
    cases.append(
        {
            "case": case,
            "statistic": statistic,
            "nResamples": n_resamples,
            "x": x,
            "y": y,
            "expected": {
                "statistic": float(result.statistic),
                "p": float(result.pvalue),
                "smallestP": smallest_p(
                    statistic, n_resamples, x, y, result.null_distribution
                ),
                "nullDistribution": [float(v) for v in result.null_distribution],
            },
        }
    )
out.write_text(
    json.dumps(
        {
            "generator": f"scipy {scipy.__version__}, numpy {numpy.__version__}",
            "cases": cases,
        },
        ensure_ascii=False,
        indent=1,
    )
    + "\n",
    encoding="utf-8",
)
print(f"{len(cases)} permutation cases", file=sys.stderr)
