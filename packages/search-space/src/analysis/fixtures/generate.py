# /// script
# requires-python = "==3.12.9"
# dependencies = ["statsmodels==0.15.0", "numpy==2.5.4", "pandas==3.1.2", "patsy==1.0.3", "formulaic==1.2.2"]
# ///
# Makes the fixture of main-effects.golden.test.ts: the main effects of an
# unbalanced, replicated run of a 3-level and a 2-level factor, fitted by
# statsmodels' formula OLS with sum coding, ols("y ~ C(retriever, Sum) +
# C(depth, Sum)").fit(method="qr"). Sum coding leaves out the last level, so
# its effect is -(sum of the others), read with t_test on that contrast: the
# estimate, its standard error and its interval at the level 0.95 and 0.9.
# The formula builds its own coding, so it checks the coding of mainEffects,
# not only the fit. Never edit expected.json by hand: run this script again.
# uv run packages/search-space/src/analysis/fixtures/generate.py
import json
import pathlib
import sys

import numpy
import pandas
import statsmodels
import statsmodels.formula.api as smf

assert sys.version.startswith("3.12.9"), sys.version
assert statsmodels.__version__ == "0.15.0", statsmodels.__version__
assert numpy.__version__ == "2.5.4", numpy.__version__

# Levels sort as they are declared in the test, so the formula's last level
# is the declaration's last level.
RETRIEVER = ["bm25", "dense", "hybrid"]
DEPTH = [10, 40]
RUNS = [
    ("bm25", 10, 0.61),
    ("bm25", 10, 0.64),
    ("bm25", 40, 0.70),
    ("dense", 10, 0.55),
    ("dense", 40, 0.66),
    ("dense", 40, 0.69),
    ("dense", 10, 0.52),
    ("hybrid", 10, 0.72),
    ("hybrid", 40, 0.80),
    ("hybrid", 40, 0.77),
]
LEVELS = [0.95, 0.9]

data = pandas.DataFrame(RUNS, columns=["retriever", "depth", "y"])
fit = smf.ols("y ~ C(retriever, Sum) + C(depth, Sum)", data).fit(method="qr")
names = list(fit.params.index)


def estimate(contrast):
    test = fit.t_test(numpy.array([contrast], dtype=float))
    return {
        "estimate": float(numpy.ravel(test.effect)[0]),
        "standardError": float(numpy.ravel(test.sd)[0]),
        "intervals": {
            str(level): [float(v) for v in numpy.ravel(test.conf_int(alpha=1 - level))]
            for level in LEVELS
        },
    }


def effects(factor, levels):
    columns = [names.index(f"C({factor}, Sum)[S.{level}]") for level in levels[:-1]]
    result = []
    for at, level in enumerate(levels):
        contrast = [0.0] * len(names)
        for column_at, column in enumerate(columns):
            if at == len(levels) - 1:
                contrast[column] = -1.0
            elif column_at == at:
                contrast[column] = 1.0
        result.append({"value": level, "effect": estimate(contrast)})
    return {"name": factor, "levels": result}


out = pathlib.Path(__file__).with_name("expected.json")
out.write_text(
    json.dumps(
        {
            "generator": f"statsmodels {statsmodels.__version__}, numpy {numpy.__version__}, pandas {pandas.__version__}, CPython {sys.version.split()[0]}",
            "runs": [{"retriever": r, "depth": d, "value": y} for r, d, y in RUNS],
            "mean": estimate([1.0] + [0.0] * (len(names) - 1)),
            "factors": [effects("retriever", RETRIEVER), effects("depth", DEPTH)],
            "residualDf": float(fit.df_resid),
        },
        indent=1,
    )
    + "\n",
    encoding="utf-8",
)
print("main-effects fixture written", file=sys.stderr)
