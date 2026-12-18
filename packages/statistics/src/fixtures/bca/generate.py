# /// script
# requires-python = "==3.12.9"
# dependencies = ["scipy==1.18.0", "numpy==2.5.5"]
# ///
# Makes the fixture of bca-interval.golden.test.ts: for each case of paired
# samples x and y, scipy.stats.bootstrap((x, y), statistic, paired=True,
# vectorized=False, method="BCa", n_resamples=n_resamples,
# rng=numpy.random.default_rng(seed)) at each confidence_level 1 - alpha,
# with alpha / 2 in each tail. Each alpha cut draws the same resamples, so
# every cut of a case has the same bootstrap_distribution, which the fixture
# holds once. The fixture also holds what BcaInterval of
# @zukhruf/statistics reads besides the distribution, as scipy's
# _bca_interval reads it: the observed statistic, statistic(x, y), and its
# jackknife, statistic(x, y) with pair i left out, for each i in order (a
# paired bootstrap resamples the indices of the pairs, one sample, so its
# jackknife leaves out one pair at a time). An end that scipy gives as NaN
# (with a DegenerateDataWarning) is null. The cases cover a symmetric mean
# difference, a skewed one, scores of 0 and 1 whose resamples tie with the
# observed statistic, a ratio of sums, a small and a local alpha, 2 pairs,
# and a degenerate case: x equals y, so every resample and every jackknife
# value is 0 and the acceleration is 0 / 0. (A same difference that is not 0
# is rarely degenerate: the means of the resamples differ from it in their
# last bits.) Never edit expected.json by hand: run this script again.
# uv run --offline packages/statistics/src/fixtures/bca/generate.py
import json
import math
import pathlib
import sys
import warnings

import numpy
import scipy
from scipy.stats import bootstrap

STATISTICS = {
    "mean(x) - mean(y)": lambda x, y: float(numpy.mean(x) - numpy.mean(y)),
    "sum(x) / sum(y)": lambda x, y: float(numpy.sum(x) / numpy.sum(y)),
}

rng = numpy.random.default_rng(8364)
SKEWED_X = [float(v) for v in numpy.round(rng.lognormal(0, 1, 30), 6)]
SKEWED_Y = [float(v) for v in numpy.round(rng.lognormal(0, 0.5, 30), 6)]
BINARY_X = [float(v) for v in rng.integers(0, 2, 25)]
BINARY_Y = [float(v) for v in rng.integers(0, 2, 25)]

CASES = [
    (
        "a symmetric mean difference",
        "mean(x) - mean(y)",
        1999,
        1,
        [0.05, 0.025, 0.01],
        [0.71, 0.33, 0.58, 0.92, 0.14, 0.66, 0.49, 0.87, 0.25, 0.6],
        [0.52, 0.41, 0.5, 0.73, 0.2, 0.61, 0.38, 0.9, 0.11, 0.47],
    ),
    (
        "a skewed mean difference",
        "mean(x) - mean(y)",
        1999,
        2,
        [0.05, 0.0125, 0.125],
        SKEWED_X,
        SKEWED_Y,
    ),
    (
        "scores of 0 and 1, whose resamples tie with the observed statistic",
        "mean(x) - mean(y)",
        1999,
        3,
        [0.05, 0.0625],
        BINARY_X,
        BINARY_Y,
    ),
    (
        "a ratio of sums",
        "sum(x) / sum(y)",
        999,
        4,
        [0.05, 0.03125],
        [3.0, 1.0, 4.0, 1.0, 5.0, 9.0, 2.0, 6.0, 5.0, 3.0, 5.0, 8.0],
        [2.0, 7.0, 1.0, 8.0, 2.0, 8.0, 1.0, 8.0, 2.0, 8.0, 4.0, 5.0],
    ),
    ("2 pairs", "mean(x) - mean(y)", 999, 5, [0.05], [0.4, 0.9], [0.1, 0.2]),
    (
        "two equal samples",
        "mean(x) - mean(y)",
        999,
        6,
        [0.05],
        [0.3, 0.5, 0.2, 0.9, 0.4],
        [0.3, 0.5, 0.2, 0.9, 0.4],
    ),
]


def end(value):
    return None if math.isnan(value) else float(value)


cases = []
for case, statistic, n_resamples, seed, alphas, x, y in CASES:
    of = STATISTICS[statistic]
    cuts = []
    distribution = None
    for alpha in alphas:
        with warnings.catch_warnings(record=True) as caught:
            warnings.simplefilter("always")
            result = bootstrap(
                (numpy.array(x), numpy.array(y)),
                of,
                paired=True,
                vectorized=False,
                method="BCa",
                confidence_level=1 - alpha,
                n_resamples=n_resamples,
                rng=numpy.random.default_rng(seed),
            )
        drawn = [float(v) for v in result.bootstrap_distribution]
        assert distribution is None or drawn == distribution, "another draw"
        distribution = drawn
        low, high = result.confidence_interval
        cuts.append(
            {
                "alpha": alpha,
                "low": end(low),
                "high": end(high),
                "degenerate": any(
                    issubclass(w.category, scipy.stats.DegenerateDataWarning)
                    for w in caught
                ),
            }
        )
    observed = of(numpy.array(x), numpy.array(y))
    jackknife = [
        of(numpy.delete(numpy.array(x), i), numpy.delete(numpy.array(y), i))
        for i in range(len(x))
    ]
    cases.append(
        {
            "case": case,
            "statistic": statistic,
            "x": x,
            "y": y,
            "observed": observed,
            "jackknife": jackknife,
            "distribution": distribution,
            "cuts": cuts,
        }
    )

assert any(cut["degenerate"] for case in cases for cut in case["cuts"])
assert any(
    min(case["distribution"]) < case["observed"]
    and case["observed"] in case["distribution"]
    for case in cases
), "no resample ties with the observed statistic"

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
print(f"{len(cases)} BCa cases", file=sys.stderr)
for case in cases:
    print(case["case"], [(c["alpha"], c["low"], c["high"]) for c in case["cuts"]], file=sys.stderr)
