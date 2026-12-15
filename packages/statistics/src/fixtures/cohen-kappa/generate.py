# /// script
# requires-python = "==3.12.9"
# dependencies = ["scikit-learn==1.10.0", "scipy==1.18.0", "numpy==2.5.5"]
# ///
# Makes the fixture of cohen-kappa.golden.test.ts: the value of
# sklearn.metrics.cohen_kappa_score(first, second, labels=labels,
# weights=weights) for each case and each weighting (None, "linear" and
# "quadratic"). The cases cover two labels, the four grades 0 to 3 of
# TREC and UMBRELA, string labels, labels in another order, a label that no
# rater gives (it changes the weights), a rater who gives one label, perfect
# agreement, agreement below chance, and more than 128 pairs. When both
# raters give one and the same label, scikit-learn returns
# replace_undefined_by: the case records null. Never edit expected.json by
# hand: run this script again.
# uv run packages/statistics/src/fixtures/cohen-kappa/generate.py
import json
import pathlib
import sys
import warnings

import numpy
import sklearn
from sklearn.exceptions import UndefinedMetricWarning
from sklearn.metrics import cohen_kappa_score

WEIGHTS = {"unweighted": None, "linear": "linear", "quadratic": "quadratic"}

# The grades of 150 pairs, drawn once with numpy.random.default_rng(8214):
# the second rater gives the first rater's grade, one grade off or any grade.
rng = numpy.random.default_rng(8214)
first_150 = rng.integers(0, 4, 150)
second_150 = numpy.clip(first_150 + rng.choice([-1, 0, 0, 1], 150), 0, 3)
second_150[rng.integers(0, 150, 20)] = rng.integers(0, 4, 20)

CASES = [
    (
        "two labels",
        [0, 1],
        [0, 1, 1, 0, 1, 1, 0, 0, 1, 1],
        [0, 1, 0, 0, 1, 1, 1, 0, 1, 1],
    ),
    (
        "the grades 0 to 3",
        [0, 1, 2, 3],
        [0, 1, 2, 3, 2, 1, 0, 3, 2, 2, 1, 0, 3, 3, 1, 2, 0, 1, 2, 3],
        [0, 1, 1, 3, 2, 2, 0, 2, 3, 2, 0, 0, 3, 2, 1, 1, 1, 1, 2, 3],
    ),
    (
        "string labels",
        ["not relevant", "related", "relevant", "perfect"],
        ["related", "relevant", "perfect", "not relevant", "relevant", "related"],
        ["related", "perfect", "perfect", "related", "relevant", "not relevant"],
    ),
    (
        "labels in another order",
        [0, 2, 1, 3],
        [0, 1, 2, 3, 2, 1, 0, 3, 2, 2, 1, 0, 3, 3, 1, 2, 0, 1, 2, 3],
        [0, 1, 1, 3, 2, 2, 0, 2, 3, 2, 0, 0, 3, 2, 1, 1, 1, 1, 2, 3],
    ),
    (
        "a label that no rater gives",
        [0, 1, 2, 3],
        [0, 1, 3, 3, 1, 0, 3, 1],
        [0, 3, 3, 1, 1, 0, 3, 0],
    ),
    (
        "a rater who gives one label",
        [0, 1, 2, 3],
        [2, 2, 2, 2, 2, 2, 2, 2],
        [2, 1, 2, 3, 2, 0, 2, 2],
    ),
    (
        "perfect agreement",
        [0, 1, 2, 3],
        [0, 1, 2, 3, 3, 1],
        [0, 1, 2, 3, 3, 1],
    ),
    (
        "agreement below chance",
        [0, 1],
        [0, 1, 0, 1, 0, 1, 0, 1],
        [1, 0, 1, 0, 1, 1, 1, 0],
    ),
    (
        "150 pairs",
        [0, 1, 2, 3],
        [int(v) for v in first_150],
        [int(v) for v in second_150],
    ),
    (
        "both raters give one and the same label",
        [0, 1, 2, 3],
        [1, 1, 1, 1],
        [1, 1, 1, 1],
    ),
]


def kappa(labels, first, second, weights):
    with warnings.catch_warnings():
        warnings.simplefilter("error", UndefinedMetricWarning)
        try:
            return float(
                cohen_kappa_score(first, second, labels=labels, weights=weights)
            )
        except UndefinedMetricWarning:
            return None


cases = []
for case, labels, first, second in CASES:
    expected = {
        name: kappa(labels, first, second, weights)
        for name, weights in WEIGHTS.items()
    }
    cases.append(
        {
            "case": case,
            "labels": labels,
            "first": first,
            "second": second,
            "expected": expected,
        }
    )

# A case is a case only while it reaches what it names.
by_name = {case["case"]: case["expected"] for case in cases}
assert all(v is None for v in by_name["both raters give one and the same label"].values())
assert by_name["labels in another order"] != by_name["the grades 0 to 3"]
inferred = cohen_kappa_score(
    CASES[4][2], CASES[4][3], weights="linear"
)
assert inferred != by_name["a label that no rater gives"]["linear"], "the unused label changes no weight"
assert by_name["agreement below chance"]["unweighted"] < 0

out = pathlib.Path(__file__).with_name("expected.json")
out.write_text(
    json.dumps(
        {
            "generator": f"scikit-learn {sklearn.__version__}, numpy {numpy.__version__}",
            "cases": cases,
        },
        ensure_ascii=False,
        indent=1,
    )
    + "\n",
    encoding="utf-8",
)
print(f"{len(cases)} kappa cases", file=sys.stderr)
