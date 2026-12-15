# /// script
# requires-python = "==3.12.9"
# dependencies = ["krippendorff==0.9.0", "numpy==2.5.5"]
# ///
# Makes the fixture of krippendorff-alpha.golden.test.ts: the value of
# krippendorff.alpha(reliability_data, value_domain=domain,
# level_of_measurement=level) for each case and each level ("nominal",
# "ordinal" and "interval"). A row of the data is one rater and a column is
# one unit; null is a missing value (numpy.nan for krippendorff). The cases
# cover the example of the krippendorff package (three raters, missing
# values), two raters who grade 0 to 3 as UMBRELA does, string values in an
# order that is not the alphabetical order, a value of the domain that no
# rater gives, values that are not whole numbers, a domain of 12 values (more
# than 128 coincidences), three raters of 60 units, five raters over 12
# values (counts that are not whole numbers), and the two cases with no
# value: every pairable value is the same (krippendorff gives nan), and no
# unit has two values (krippendorff raises). Each records null. The string
# case has no interval value. Never edit expected.json by hand: run this
# script again.
# uv run packages/statistics/src/fixtures/krippendorff-alpha/generate.py
import json
import pathlib
import sys
import warnings
from importlib.metadata import version

import krippendorff
import numpy

LEVELS = ["nominal", "ordinal", "interval"]

# 3 raters of 60 units, drawn once with numpy.random.default_rng(7182): each
# rater gives the true grade, one grade off or nothing.
rng = numpy.random.default_rng(7182)
truth = rng.integers(0, 4, 60)
three_raters = []
for _ in range(3):
    row = numpy.clip(truth + rng.choice([-1, 0, 0, 0, 1], 60), 0, 3).tolist()
    for unit in rng.integers(0, 60, 8):
        row[int(unit)] = None
    three_raters.append(row)

# 2 raters of 40 units over the values 0 to 11.
twelve = rng.integers(0, 12, 40)
twelve_values = [
    twelve.tolist(),
    numpy.clip(twelve + rng.integers(-2, 3, 40), 0, 11).tolist(),
]

# 5 raters of 30 units over the values 0 to 11, some missing: a unit with
# 3, 4 or 5 values divides its coincidences by 2, 3 or 4, so the counts are
# not whole numbers, and the ordinal metric adds up to 12 of them.
five_raters = []
truth_12 = rng.integers(0, 12, 30)
for _ in range(5):
    row = numpy.clip(truth_12 + rng.integers(-2, 3, 30), 0, 11).tolist()
    for unit in rng.integers(0, 30, 6):
        row[int(unit)] = None
    five_raters.append(row)

CASES = [
    (
        "the example of the krippendorff package",
        [1, 2, 3, 4],
        [
            [None, None, None, None, None, 3, 4, 1, 2, 1, 1, 3, 3, None, 3],
            [1, None, 2, 1, 3, 3, 4, 3, None, None, None, None, None, None, None],
            [None, None, 2, 1, 3, 4, 4, None, 2, 1, 1, 3, 3, None, 4],
        ],
    ),
    (
        "two raters who grade 0 to 3",
        [0, 1, 2, 3],
        [
            [0, 1, 2, 3, 2, 1, 0, 3, 2, 2, 1, 0, 3, 3, 1, 2, 0, 1, 2, 3],
            [0, 1, 1, 3, 2, 2, 0, 2, 3, None, 0, 0, 3, 2, 1, 1, 1, None, 2, 3],
        ],
    ),
    (
        "string values in their own order",
        ["low", "mid", "high"],
        [
            ["low", "mid", "high", "high", None, "mid", "low"],
            ["low", "high", "high", "mid", "mid", "mid", None],
            ["mid", "mid", "high", None, "mid", "low", "low"],
        ],
    ),
    (
        "a value of the domain that no rater gives",
        [0, 1, 2, 3],
        [[0, 1, 3, 3, 1, 0, 3, 1], [0, 3, 3, 1, 1, 0, 3, 0]],
    ),
    (
        "values that are not whole numbers",
        [0, 0.5, 1, 1.5, 2],
        [[0, 0.5, 1, 1.5, 2, 1, 0.5], [0, 1, 1, 2, 2, 0.5, None]],
    ),
    ("a domain of 12 values", list(range(12)), twelve_values),
    ("three raters of 60 units", [0, 1, 2, 3], three_raters),
    ("five raters over 12 values", list(range(12)), five_raters),
    (
        "every pairable value is the same",
        [0, 1, 2, 3],
        [[2, 2, None, 2], [2, 2, 1, None]],
    ),
    (
        "no unit has two values",
        [0, 1, 2, 3],
        [[0, None, 2], [None, 1, None]],
    ),
]


def alpha(domain, data, level):
    if level == "interval" and isinstance(domain[0], str):
        return None
    reliability = numpy.array(
        [[numpy.nan if v is None else v for v in row] for row in data]
    )
    with warnings.catch_warnings():
        warnings.simplefilter("ignore", RuntimeWarning)
        try:
            value = krippendorff.alpha(
                reliability_data=reliability,
                value_domain=domain,
                level_of_measurement=level,
            )
        except ValueError as error:
            assert "at least one unit with values assigned by at least two coders" in str(
                error
            ), error
            return None
    return None if numpy.isnan(value) else float(value)


cases = []
for case, domain, data in CASES:
    cases.append(
        {
            "case": case,
            "domain": domain,
            "data": data,
            "expected": {level: alpha(domain, data, level) for level in LEVELS},
        }
    )

# A case is a case only while it reaches what it names.
by_name = {case["case"]: case["expected"] for case in cases}
assert all(v is None for v in by_name["every pairable value is the same"].values())
assert all(v is None for v in by_name["no unit has two values"].values())
assert len(CASES[5][1]) ** 2 > 128

out = pathlib.Path(__file__).with_name("expected.json")
out.write_text(
    json.dumps(
        {
            "generator": f"krippendorff {version('krippendorff')}, numpy {numpy.__version__}",
            "cases": cases,
        },
        ensure_ascii=False,
        indent=1,
    )
    + "\n",
    encoding="utf-8",
)
print(f"{len(cases)} alpha cases", file=sys.stderr)
