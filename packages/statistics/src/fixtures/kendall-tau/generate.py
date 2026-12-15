# /// script
# requires-python = "==3.12.9"
# dependencies = ["scipy==1.18.0", "numpy==2.5.5"]
# ///
# Makes the fixture of kendall-tau-b.golden.test.ts: the statistic and the
# pvalue of scipy.stats.kendalltau(x, y), with its defaults (variant="b",
# method="auto", alternative="two-sided"), for each case. The cases cover
# each way of the exact p-value (2 pairs, every pair in order, one pair out
# of order, tau 0, the recursion for 5, 25, 29 and 33 pairs, and 200 pairs with at most
# one pair out of order), the asymptotic p-value without ties (34 pairs) and
# with ties in x, in y and in both, a negative tau, each way of scipy's
# special.ndtr (|z| below 1, from 1 to the square root of 2, up to 8 times
# the square root of 2, up to 9 times, above it, a |z| whose exp is a
# subnormal number, one past Cephes' MAXLOG, where Cephes gives 0 before
# exp does, and one where exp underflows), and the cases with no value: every pair tied in x or in y,
# one pair and no pairs (scipy gives nan; each records null). Five cases
# come from the fuzz of the review of #7182, where the asymptotic p-value of
# this package is 1 or 2 ULP from SciPy's. Never edit
# expected.json by hand: run this script again.
# uv run packages/statistics/src/fixtures/kendall-tau/generate.py
import json
import math
import pathlib
import sys
import warnings

import numpy
import scipy
from scipy.special import ndtri
from scipy.stats import kendalltau

rng = numpy.random.default_rng(8214)


def permutation(n):
    return [int(v) + 1 for v in rng.permutation(n)]


def graded(n, noise):
    # Grades 0 to 3 and scores: the score is the grade plus noise, so the
    # grades have ties and the scores have none.
    grades = rng.integers(0, 4, n)
    scores = numpy.round(grades + rng.normal(0, noise, n), 3)
    return [int(v) for v in grades], [float(v) for v in scores]


def abs_z(x, y):
    # |z| of the asymptotic p-value, read back from p = 2 * ndtr(-|z|).
    return float(-ndtri(kendalltau(x, y).pvalue / 2))


def graded_with_z(n, noise, low, high):
    # The first of 1000 draws whose |z| is from low to high.
    for _ in range(1000):
        x, y = graded(n, noise)
        if low <= abs_z(x, y) < high:
            return x, y
    raise AssertionError(f"no draw of {n} pairs has |z| from {low} to {high}")


def z_of(x, y):
    # |z| of scipy's asymptotic p-value, by the variance of _kendalltau, for
    # a p-value too small to read |z| back: only to choose a case.
    x, y = numpy.asarray(x, float), numpy.asarray(y, float)
    n = len(x)

    def ties(values):
        counts = numpy.unique(values, return_counts=True)[1]
        counts = counts[counts > 1]
        return (
            int((counts * (counts - 1) // 2).sum()),
            int((counts * (counts - 1.0) * (counts - 2)).sum()),
            int((counts * (counts - 1.0) * (2 * counts + 5)).sum()),
        )

    xtie, x0, x1 = ties(x)
    ytie, y0, y1 = ties(y)
    difference = sum(
        int(numpy.sum(numpy.sign(x[i] - x[i + 1 :]) * numpy.sign(y[i] - y[i + 1 :])))
        for i in range(n)
    )
    m = n * (n - 1.0)
    variance = (
        (m * (2 * n + 5) - x1 - y1) / 18
        + (2 * xtie * ytie) / m
        + x0 * y0 / (9 * m * (n - 2))
    )
    return abs(difference) / math.sqrt(variance)


# MAXLOG of Cephes: erfc(x) of ndtr gives 0 when x^2 is above it.
MAXLOG = 7.09782712893383996843e2


def rounded_ranks_with(low, high):
    # Ranks and the rank plus noise, rounded: the first of 100 draws whose
    # x^2 is from low to high, where x = |z| / sqrt(2) is what ndtr gives to
    # Cephes' erfc.
    for _ in range(100):
        x = list(range(1, 1001))
        y = [int(v) for v in numpy.round(numpy.arange(1, 1001) + rng.normal(0, 100.0, 1000))]
        if low <= (z_of(x, y) * math.sqrt(0.5)) ** 2 < high:
            return x, y
    raise AssertionError(f"no draw has x^2 from {low} to {high}")


in_order_200 = list(range(1, 201))
one_out_of_200 = list(range(1, 201))
one_out_of_200[10], one_out_of_200[11] = one_out_of_200[11], one_out_of_200[10]
one_out_of_10 = [1, 2, 3, 5, 4, 6, 7, 8, 9, 10]
grades_30, scores_30 = graded(30, 0.8)
# 1000 ranks and the rank plus noise, rounded, so y has ties.
ranks_1000 = list(range(1, 1001))
rounded_1000 = [int(v) for v in numpy.round(numpy.arange(1, 1001) + rng.normal(0, 0.5, 1000))]

CASES = [
    ("2 pairs", "exact", [1, 2], [2, 1]),
    ("5 pairs without ties", "exact", [1, 2, 3, 4, 5], [3, 1, 2, 5, 4]),
    ("every pair in order", "exact", list(range(1, 11)), list(range(1, 11))),
    ("one pair out of order", "exact", list(range(1, 11)), one_out_of_10),
    ("tau 0 with 4 pairs", "exact", [1, 2, 3, 4], [2, 4, 1, 3]),
    ("25 pairs without ties", "exact", list(range(1, 26)), permutation(25)),
    ("29 pairs without ties", "exact", list(range(1, 30)), permutation(29)),
    ("33 pairs without ties", "exact", list(range(1, 34)), permutation(33)),
    ("200 pairs in order", "exact", in_order_200, in_order_200),
    ("200 pairs, one out of order", "exact", in_order_200, one_out_of_200),
    ("34 pairs without ties", "asymptotic", list(range(1, 35)), permutation(34)),
    ("grades and scores", "asymptotic", grades_30, scores_30),
    ("scores and grades", "asymptotic", scores_30, grades_30),
    (
        "ties in both",
        "asymptotic",
        [1, 1, 2, 2, 3, 3, 3, 4],
        [1, 2, 1, 3, 3, 3, 4, 4],
    ),
    (
        "a negative tau",
        "asymptotic",
        [0, 1, 1, 2, 2, 3, 3, 3, 0, 1],
        [0.9, 0.7, 0.8, 0.4, 0.5, 0.1, 0.2, 0.3, 0.6, 0.65],
    ),
    ("|z| below 1", "asymptotic", *graded_with_z(40, 6.0, 0.0, 1.0)),
    (
        "|z| from 1 to the square root of 2",
        "asymptotic",
        *graded_with_z(40, 6.0, 1.0, math.sqrt(2)),
    ),
    (
        "|z| up to 8 times the square root of 2",
        "asymptotic",
        *graded_with_z(60, 1.0, 3.0, 8 * math.sqrt(2)),
    ),
    (
        "|z| up to 9 times the square root of 2",
        "asymptotic",
        *graded_with_z(120, 0.5, 8 * math.sqrt(2), 9 * math.sqrt(2)),
    ),
    (
        "|z| above 9 times the square root of 2",
        "asymptotic",
        *graded_with_z(200, 0.4, 9 * math.sqrt(2), 30.0),
    ),
    (
        "|z| where exp gives a subnormal number",
        "asymptotic",
        *rounded_ranks_with(-math.log(sys.float_info.min), MAXLOG),
    ),
    (
        "|z| past MAXLOG, where exp is not yet 0",
        "asymptotic",
        *rounded_ranks_with(MAXLOG, -math.log(5e-324)),
    ),
    ("1000 pairs: exp underflows", "asymptotic", ranks_1000, rounded_1000),
    # Cases of the fuzz of the review of #7182 (numpy.random.default_rng(12345))
    # whose asymptotic p-value of this package differs from SciPy's by 1 or
    # 2 ULP: V8's Math.exp gives other last bits than the exp of the C
    # library in Cephes' erfc.
    ("review fuzz: 5 pairs, p 2 ULP apart", "asymptotic", [4, 2, 2, 6, 3], [5, 4, 0, 5, 1]),
    ("review fuzz: 5 other pairs, p 2 ULP apart", "asymptotic", [5, 0, 3, 0, 2], [4, 3, 5, 2, 3]),
    (
        "review fuzz: 7 pairs, p 1 ULP apart",
        "asymptotic",
        [2, 3, 0, 3, 3, 1, 3],
        [2.91, 3.23, 0.16, 1.24, 2.71, 0.46, 4.08],
    ),
    (
        "review fuzz: 10 pairs, p 1 ULP apart",
        "asymptotic",
        [4, 6, 0, 3, 9, 5, 1, 2, 8, 7],
        [5, 7, 2, 2, 9, 7, -1, 3, 7, 5],
    ),
    (
        "review fuzz: 10 graded pairs, p 1 ULP apart",
        "asymptotic",
        [3, 0, 1, 1, 1, 0, 2, 1, 2, 3],
        [3.62, -0.61, 0.71, 1.76, 1.46, -1.36, 1.79, 0.8, 2.41, 3.0],
    ),
    ("every pair tied in x", None, [2, 2, 2, 2], [1, 2, 3, 4]),
    ("every pair tied in y", None, [1, 2, 3, 4], [0, 0, 0, 0]),
    ("one pair", None, [1], [1]),
    ("no pairs", None, [], []),
]


def method(x, y):
    # scipy's choice of method="auto" (scipy/stats/_stats_py.py,
    # _kendalltau): exact without ties when n <= 33 or at most one pair is
    # out of order (or in order), else asymptotic.
    n = len(x)
    ties = len(set(x)) < n or len(set(y)) < n
    if n < 2 or len(set(x)) == 1 or len(set(y)) == 1:
        return None
    if ties:
        return "asymptotic"
    pairs = n * (n - 1) // 2
    discordant = sum(
        1
        for i in range(n)
        for j in range(i + 1, n)
        if (x[i] - x[j]) * (y[i] - y[j]) < 0
    )
    return "exact" if n <= 33 or min(discordant, pairs - discordant) <= 1 else "asymptotic"


cases = []
for case, expected_method, x, y in CASES:
    assert method(x, y) == expected_method, (case, method(x, y))
    with warnings.catch_warnings():
        warnings.simplefilter("ignore")
        result = kendalltau(x, y)
    statistic, pvalue = float(result.statistic), float(result.pvalue)
    if expected_method is None:
        assert math.isnan(statistic) and math.isnan(pvalue), case
        expected = None
    else:
        expected = {"statistic": statistic, "p": pvalue}
    cases.append(
        {"case": case, "method": expected_method, "x": x, "y": y, "expected": expected}
    )

# A case is a case only while it reaches what it names.
by_name = {case["case"]: case["expected"] for case in cases}
assert by_name["1000 pairs: exp underflows"]["p"] == 0.0
assert 0.0 < by_name["|z| where exp gives a subnormal number"]["p"] < sys.float_info.min
assert by_name["|z| past MAXLOG, where exp is not yet 0"]["p"] == 0.0
assert by_name["|z| above 9 times the square root of 2"]["p"] > 0.0
assert by_name["a negative tau"]["statistic"] < 0
assert by_name["tau 0 with 4 pairs"] == {"statistic": 0.0, "p": 1.0}

out = pathlib.Path(__file__).with_name("expected.json")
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
print(f"{len(cases)} kendall tau cases", file=sys.stderr)
