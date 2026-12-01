# /// script
# requires-python = "==3.12.9"
# dependencies = ["numpy==2.5.4"]
# ///
# Makes the fixture of add-reduceat.test.ts: numpy.add.reduceat of 1-D
# float64 arrays at increasing starts. The segments run from 1 value to more
# than 128 (each branch of numpy's pairwise_sum after the first value, as for
# numpy.sum), and the random values have nine orders of magnitude, so a
# segment summed from left to right gives other bits. Never edit
# expected.json by hand: run this script again.
# uv run packages/statistics/src/fixtures/add-reduceat/generate.py
import json
import sys
from functools import reduce
from pathlib import Path

import numpy as np

assert sys.version.startswith("3.12.9"), sys.version
assert np.__version__ == "2.5.4", np.__version__

rng = np.random.default_rng(6830)
# The lengths of the segments of each array.
segments = [[1], [3, 1, 4], [9, 10, 17], [8, 1, 130, 20], [300, 2, 64]]
cases = []
for lengths in segments:
    values = rng.normal(size=sum(lengths)) * 10.0 ** rng.integers(-3, 6, size=sum(lengths))
    starts = np.cumsum([0, *lengths[:-1]])
    cases.append({
        "values": values.tolist(),
        "starts": starts.tolist(),
        "sums": np.add.reduceat(values, starts).tolist(),
    })

left_to_right = sum(
    reduce(lambda total, value: total + value, case["values"][start:end], 0.0) != total
    for case in cases
    for start, end, total in zip(case["starts"], [*case["starts"][1:], len(case["values"])], case["sums"])
)
assert left_to_right >= 4, left_to_right

fixture = {"generator": f"generate.py: NumPy {np.__version__}, CPython {sys.version.split()[0]}", "cases": cases}
(Path(__file__).parent / "expected.json").write_text(json.dumps(fixture, indent=1) + "\n")
print(f"{len(cases)} arrays, {left_to_right} segments whose sum from left to right differs")
