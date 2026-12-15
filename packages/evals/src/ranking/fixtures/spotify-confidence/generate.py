# /// script
# requires-python = "==3.12.9"
# dependencies = ["spotify-confidence==4.1.0", "bokeh==3.4.3", "numpy==2.5.5", "pandas==2.3.3"]
# ///
# Makes the fixture of spotify-confidence.golden.test.ts with Spotify's
# confidence 4.1.0, the library of the risk-aware decision rule (ADR 0020):
# uv run packages/evals/src/ranking/fixtures/spotify-confidence/generate.py
#
# bokeh is pinned to 3.4.3 because chartify, which confidence imports, reads
# bokeh.io.export._SVG_SCRIPT, which later bokeh releases do not have.
#
# Each case is one guardrail of a baseline run and a change run on the same
# 200 queries, drawn here from numpy.random.default_rng: a measure where an
# increase is preferred, with values in eighths (such as nDCG@10), or one
# where a decrease is, with whole values (such as a latency in ms), so every
# sum is exact in floating point and both sides reach the same means to the
# last bit. The change is the baseline plus noise of mean 0, well within the
# margin, or plus a loss larger than the margin. The margin is 0.25 of the
# baseline's mean for the eighths and 0.1 for the whole values, so that the
# unpaired z-test of confidence shows the change within the margin
# non-inferior on 200 queries.
#
# For each case expected.json holds the per-query values, the relative margin
# and the preferred direction that confidence takes as
# non_inferiority_margins=(margin, preference), and what ZTest.difference gives
# for level_1="baseline" and level_2="change": null_hypothesis, the threshold
# of the non-inferiority test on change - baseline; the finite end of its
# one-sided interval (ci_lower for "increase", ci_upper for "decrease"); alpha;
# and is_significant, whether the test shows the change non-inferior.
# confidence's test is a two-sample z-test, not the paired bootstrap of
# @zukhruf/evals, so the golden test compares the threshold to the last bit
# and the side, level and outcome of the test, not the bound.
# Never edit expected.json by hand: run this script again.
import json
import math
import platform
import warnings
from pathlib import Path

import numpy as np
import pandas as pd

warnings.filterwarnings("ignore")
import spotify_confidence as confidence  # noqa: E402

assert platform.python_version() == "3.12.9", platform.python_version()

HERE = Path(__file__).resolve().parent
N = 200
data = np.random.default_rng(8014)


def increase(loss):
    baseline = data.integers(0, 9, N)
    change = baseline + data.integers(-1, 2, N) - loss
    return baseline / 8, change / 8


def decrease(loss):
    baseline = data.integers(80, 121, N)
    change = baseline + data.integers(-5, 6, N) + loss
    return baseline.astype(float), change.astype(float)


def case(name, preference, margin, values):
    baseline, change = values
    frame = pd.DataFrame(
        {
            "group": ["baseline", "change"],
            "sum": [baseline.sum(), change.sum()],
            "sumsq": [(baseline * baseline).sum(), (change * change).sum()],
            "count": [N, N],
        }
    )
    test = confidence.ZTest(
        frame,
        numerator_column="sum",
        numerator_sum_squares_column="sumsq",
        denominator_column="count",
        categorical_group_columns="group",
    )
    row = test.difference(
        level_1="baseline",
        level_2="change",
        non_inferiority_margins=(margin, preference),
        verbose=True,
    ).iloc[0]
    bound = "ci_lower" if preference == "increase" else "ci_upper"
    other = "ci_upper" if preference == "increase" else "ci_lower"
    assert math.isinf(row[other]), row[other]
    return {
        "case": name,
        "preference": preference,
        "margin": margin,
        "baseline": baseline.tolist(),
        "change": change.tolist(),
        "confidence": {
            "null_hypothesis": float(row["null_hypothesis"]),
            "bound": bound,
            "value": float(row[bound]),
            "alpha": float(row["alpha"]),
            "is_significant": bool(row["is_significant"]),
        },
    }


cases = [
    case("an increase preferred, the change within the margin", "increase", 0.25, increase(0)),
    case("an increase preferred, the change beyond the margin", "increase", 0.25, increase(2)),
    case("a decrease preferred, the change within the margin", "decrease", 0.1, decrease(0)),
    case("a decrease preferred, the change beyond the margin", "decrease", 0.1, decrease(15)),
]
(HERE / "expected.json").write_text(json.dumps({"cases": cases}, indent=2) + "\n")
