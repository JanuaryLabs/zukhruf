# /// script
# requires-python = "==3.12.9"
# dependencies = ["numpy==2.5.4"]
# ///
# Makes the fixture of libm.golden.test.ts with CPython:
# uv run packages/mteb/src/dependencies/fixtures/libm/generate.py
#
# It writes expected.json: math.log of the integers 1 to 16384 (float64,
# little-endian, base64), with the integers whose log is not the correctly
# rounded one and that correctly rounded value. np.log gives the same values
# (the script checks it), since both call the log of the C library.
# Never edit this file by hand: run this script again.
import base64
import importlib.metadata
import json
import math
import platform
import sys
from decimal import Decimal, getcontext
from pathlib import Path

import numpy as np

HERE = Path(__file__).parent

getcontext().prec = 60
logs = np.log(np.arange(1, 16385, dtype=np.float64))
misrounded = [
    {"x": x, "correctly_rounded": float(Decimal(x).ln())}
    for x in range(1, 16385)
    if math.log(x) != float(Decimal(x).ln())
]
assert all(math.log(x) == float(logs[x - 1]) for x in range(1, 16385))

generator = (
    f"generate.py: numpy {importlib.metadata.version('numpy')}, "
    f"CPython {platform.python_version()}, {platform.system()} {platform.machine()}"
)
(HERE / "expected.json").write_text(
    json.dumps(
        {
            "generator": generator,
            "values": base64.b64encode(logs.astype("<f8").tobytes()).decode("ascii"),
            "misrounded": misrounded,
        }
    )
    + "\n",
    encoding="utf-8",
)
print(f"{generator}: {len(misrounded)} misrounded logs", file=sys.stderr)
