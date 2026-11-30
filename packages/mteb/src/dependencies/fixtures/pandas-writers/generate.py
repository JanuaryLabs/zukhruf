# /// script
# requires-python = "==3.12.9"
# dependencies = ["pandas==3.1.0", "numpy==2.5.4"]
# ///
# Makes the fixture of pandas-writers.golden.test.ts with pandas:
# uv run packages/mteb/src/dependencies/fixtures/pandas-writers/generate.py
#
# It builds each table below as pd.DataFrame(rows, columns=...) and writes
# expected.json: the columns and rows of each table, and what
# to_csv(index=False) gives for it. Never edit expected.json by hand: run
# this script again.
import importlib.metadata
import json
import math
import platform
import sys
from pathlib import Path

VERSIONS = {
    "pandas": "3.1.0",
    "numpy": "2.5.4",
}
for name, version in VERSIONS.items():
    assert importlib.metadata.version(name) == version, (name, importlib.metadata.version(name))
assert platform.python_version() == "3.12.9", platform.python_version()

import pandas as pd  # noqa: E402

HERE = Path(__file__).resolve().parent
NAN = math.nan
INF = math.inf

EDGE_CASES = [
    (
        "text that needs quotes",
        ["name", "note"],
        [
            ["a,b", 'say "hi"'],
            ["line\nbreak", "carriage\rreturn"],
            ["pipe | here", "& % $ # _ { } ~ ^ \\"],
            ["café ünïcode", "tab\there"],
            ["", " leading and trailing "],
        ],
    ),
    (
        "floats",
        ["model", "score"],
        [
            ["one", 1.0],
            ["small", 1e-05],
            ["large", 1e16],
            ["negative", -0.25],
            ["long", 0.123456789],
            ["million", 1234567.0],
            ["zero", 0.0],
            ["missing", NAN],
            ["infinite", INF],
            ["negative infinite", -INF],
            ["thousand", 1000.5],
        ],
    ),
    (
        "missing values in each kind of column",
        ["text", "number", "flag", "flag or none", "nothing"],
        [
            ["x", 0.5, True, True, None],
            [None, None, False, None, None],
            ["z", 2.0, True, False, None],
        ],
    ),
    (
        "a column of numbers and text",
        ["mixed", "score"],
        [
            [1.0, 0.1],
            ["text", 0.2],
            [True, 0.3],
            [None, 0.4],
            [0.5, 0.5],
        ],
    ),
    (
        "a table without rows",
        ["model_name", "score"],
        [],
    ),
    (
        "rounding ties",
        ["name", "score"],
        [
            ["fixed tie", 0.0078125],
            ["g tie", 1234565.0],
            ["half", 2.5],
            ["large", 1e21],
            ["tiny negative", -1e-9],
        ],
    ),
    (
        "one column with an empty text and a missing value",
        ["only"],
        [[""], ["x"], [None]],
    ),
    (
        "a header and a cell on two lines",
        ["multi\nline header", "score"],
        [["a", 1.5], ["b\nc", 2.25], ["", 3.0]],
    ),
]


def cell(value):
    if isinstance(value, float) and not math.isfinite(value):
        return repr(value).replace("nan", "NaN").replace("inf", "Infinity")
    return value


entries = []
for name, columns, rows in EDGE_CASES:
    df = pd.DataFrame(rows, columns=pd.Index(columns, dtype=object))
    entries.append(
        {
            "name": name,
            "columns": columns,
            "rows": [[cell(item) for item in row] for row in rows],
            "csv": df.to_csv(index=False),
        }
    )

generator = f"generate.py: pandas {VERSIONS['pandas']}, numpy {VERSIONS['numpy']}, CPython {platform.python_version()}"
(HERE / "expected.json").write_text(
    json.dumps({"generator": generator, "tables": entries}, ensure_ascii=False, indent=1) + "\n",
    encoding="utf-8",
)
print(f"{generator}: {len(entries)} tables", file=sys.stderr)
