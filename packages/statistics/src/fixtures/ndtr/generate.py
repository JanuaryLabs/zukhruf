# /// script
# requires-python = "==3.12.9"
# dependencies = ["scipy==1.18.0", "numpy==2.5.5"]
# ///
# Makes the ndtr fixture of kendall-tau-b.golden.test.ts: the value of
# scipy.special.ndtr(z) for each z, and the way of Cephes' ndtr that z
# takes, with x = z * sqrt(1/2):
# - "erf": |x| below sqrt(1/2), 0.5 + 0.5 * erf(x);
# - "1 - erf": erfc(|x|) for |x| from sqrt(1/2) to 1, which is 1 - erf;
# - "erfc P/Q" and "erfc R/S": erfc(|x|) with exp(-x^2), for |x| from 1 to
#   8 and from 8 on;
# - "past MAXLOG": x^2 above MAXLOG, where erfc gives 0.
# Each way has several z, on both sides of 0. The ways with exp read the
# exp of the C library; V8's Math.exp can give other last bits. Some z come
# from the fuzz of the review of #7182 (numpy.random.default_rng(12345)),
# where ndtr of this package differs from SciPy's by 1 to 4 ULP, the most
# the fuzz found (60,000 z). Never edit expected.json by hand: run this
# script again.
# uv run packages/statistics/src/fixtures/ndtr/generate.py
import json
import math
import pathlib
import sys

import numpy
import scipy
from scipy.special import ndtr

MAXLOG = 7.09782712893383996843e2

Z = {
    "erf": [0.0, -0.3, 0.5, -0.9, 0.99],
    "1 - erf": [-1.0, -1.2, 1.3, -1.41],
    "erfc P/Q": [
        -1.5,
        2.0,
        -2.979662449220598,
        -6.881336685127728,
        -7.156718118045831,
        -8.456906752446002,
        -8.873591329626791,
        -9.15271478686175,
        -10.946280070849916,
    ],
    "erfc R/S": [
        -11.5,
        12.0,
        -16.428025078522566,
        -18.098145400801002,
        -19.291728108565813,
        -19.434065977877253,
        -22.389203556361103,
        -29.641782322220802,
        -32.32816515247103,
        -37.6,
    ],
    "past MAXLOG": [-37.7, -38.5, -40.0, 40.0],
}


def way(z):
    x = abs(z * math.sqrt(0.5))
    if x < math.sqrt(0.5):
        return "erf"
    if x < 1:
        return "1 - erf"
    if x * x > MAXLOG:
        return "past MAXLOG"
    return "erfc P/Q" if x < 8 else "erfc R/S"


cases = []
for name, zs in Z.items():
    for z in zs:
        assert way(z) == name, (z, way(z), name)
        cases.append({"way": name, "z": z, "ndtr": float(ndtr(z))})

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
print(f"{len(cases)} ndtr cases", file=sys.stderr)
