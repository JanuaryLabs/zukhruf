# /// script
# requires-python = "==3.12.9"
# dependencies = ["scipy==1.18.0", "numpy==2.5.5"]
# ///
# Makes the fixture of ndtri.golden.test.ts: the value of
# scipy.special.ndtri(y) for each y, and the way of Cephes' ndtri that y
# takes, after y above 1 - exp(-2) is read as 1 - y with the sign turned:
# - "P0/Q0": y from exp(-2) to 1 - exp(-2), a rational function of
#   (y - 0.5)^2, with no log;
# - "P1/Q1": x = sqrt(-2 log y) below 8, y from exp(-32) to exp(-2);
# - "P2/Q2": x from 8 on, y below exp(-32);
# - "end": y 0 or 1, -inf and inf.
# Each way has several y, below and above 0.5. The ways with log read the
# log of the C library; V8's Math.log can give other last bits. Some y come
# from numpy.random.default_rng(8364), and the last ones from a fuzz of
# 150,000 y (#8364), where ndtri of this package differs from SciPy's by 4
# and 5 ULP, the most the fuzz found; the central way never differed. Never
# edit expected.json by hand: run this script again.
# uv run --offline packages/statistics/src/fixtures/ndtri/generate.py
import json
import math
import pathlib
import sys

import numpy
import scipy
from scipy.special import ndtri

EXP_2 = 0.13533528323661269189


def way(y):
    if y in (0.0, 1.0):
        return "end"
    if y > 1.0 - EXP_2:
        y = 1.0 - y
    if y > EXP_2:
        return "P0/Q0"
    return "P1/Q1" if math.sqrt(-2.0 * math.log(y)) < 8.0 else "P2/Q2"


rng = numpy.random.default_rng(8364)
ys = [
    0.0,
    1.0,
    0.5,
    0.025,
    0.975,
    0.05,
    0.95,
    0.0125,
    0.9875,
    0.2,
    0.8,
    0.14,
    0.86,
    0.13,
    0.87,
    1e-3,
    1e-6,
    1e-10,
    1e-13,
    1e-15,
    1e-30,
    1e-100,
    1e-300,
    5e-324,
    1 - 1e-10,
    1 - 2**-53,
    *[float(v) for v in rng.uniform(0, 1, 40)],
    *[float(10.0 ** v) for v in rng.uniform(-320, -1, 40)],
    0.9550350251286895,
    0.9576406545456997,
    0.09186341116740038,
    0.10339054406063253,
]
cases = [{"way": way(y), "y": y, "ndtri": float(ndtri(y))} for y in ys]
for name in ("P0/Q0", "P1/Q1", "P2/Q2", "end"):
    assert any(case["way"] == name for case in cases), f"no y takes {name}"


def finite(value):
    return value if math.isfinite(value) else ("inf" if value > 0 else "-inf")


out = pathlib.Path(__file__).with_name("expected.json")
out.write_text(
    json.dumps(
        {
            "generator": f"scipy {scipy.__version__}, numpy {numpy.__version__}",
            "cases": [{**case, "ndtri": finite(case["ndtri"])} for case in cases],
        },
        ensure_ascii=False,
        indent=1,
    )
    + "\n",
    encoding="utf-8",
)
print(f"{len(cases)} ndtri cases", file=sys.stderr)
