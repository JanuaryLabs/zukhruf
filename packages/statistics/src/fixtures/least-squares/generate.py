# /// script
# requires-python = "==3.12.9"
# dependencies = ["statsmodels==0.15.0", "numpy==2.5.4"]
# ///
# Makes the fixture of least-squares.golden.test.ts: the fit of statsmodels'
# OLS(y, x).fit(method="qr") for each case: params, bse, df_resid, scale,
# cov_params() and conf_int(alpha) at the levels 0.95 and 0.9. The cases are
# a random design with an intercept and two continuous columns, a 3 x 2
# factorial with two replicates in sum (deviation) coding, and an unbalanced
# design in sum coding whose response has a large offset. Never edit
# expected.json by hand: run this script again.
# uv run packages/statistics/src/fixtures/least-squares/generate.py
import json
import pathlib
import sys

import numpy
import statsmodels
from statsmodels.regression.linear_model import OLS

assert sys.version.startswith("3.12.9"), sys.version
assert statsmodels.__version__ == "0.15.0", statsmodels.__version__
assert numpy.__version__ == "2.5.4", numpy.__version__

rng = numpy.random.default_rng(8819)


def sum_coded(levels, level):
    # The columns of one factor in sum coding: +1 for its level, -1 for the
    # last (reference) level, 0 otherwise.
    return [
        -1.0 if level == levels - 1 else (1.0 if level == column else 0.0)
        for column in range(levels - 1)
    ]


def continuous():
    n = 12
    x = [[1.0, float(a), float(b)] for a, b in rng.normal(size=(n, 2))]
    y = [float(3 + 2 * row[1] - row[2] + e) for row, e in zip(x, rng.normal(scale=0.5, size=n))]
    return x, y


def factorial():
    runs = [(a, b) for _ in range(2) for a in range(3) for b in range(2)]
    x = [[1.0, *sum_coded(3, a), *sum_coded(2, b)] for a, b in runs]
    y = [float(10 + a - 0.5 * b + e) for (a, b), e in zip(runs, rng.normal(scale=0.3, size=len(runs)))]
    return x, y


def unbalanced():
    runs = [(0, 0), (0, 1), (1, 0), (1, 1), (2, 0), (2, 1), (3, 0), (3, 1), (0, 0), (1, 1), (3, 0)]
    x = [[1.0, *sum_coded(4, a), *sum_coded(2, b)] for a, b in runs]
    y = [float(1e6 + 3 * a + b + e) for (a, b), e in zip(runs, rng.normal(size=len(runs)))]
    return x, y


CASES = [
    ("random design with two continuous columns", continuous()),
    ("3 x 2 factorial with two replicates in sum coding", factorial()),
    ("unbalanced design in sum coding with a large offset", unbalanced()),
]
LEVELS = [0.95, 0.9]


def fit(x, y):
    result = OLS(numpy.array(y), numpy.array(x)).fit(method="qr")
    return {
        "coefficients": [float(v) for v in result.params],
        "standardErrors": [float(v) for v in result.bse],
        "residualDf": float(result.df_resid),
        "scale": float(result.scale),
        "covariance": [[float(v) for v in row] for row in result.cov_params()],
        "intervals": {
            str(level): [[float(low), float(high)] for low, high in result.conf_int(alpha=1 - level)]
            for level in LEVELS
        },
    }


out = pathlib.Path(__file__).with_name("expected.json")
out.write_text(
    json.dumps(
        {
            "generator": f"statsmodels {statsmodels.__version__}, numpy {numpy.__version__}, CPython {sys.version.split()[0]}",
            "cases": [{"case": case, "x": x, "y": y, **fit(x, y)} for case, (x, y) in CASES],
        },
        indent=1,
    )
    + "\n",
    encoding="utf-8",
)
print(f"{len(CASES)} least-squares cases", file=sys.stderr)
