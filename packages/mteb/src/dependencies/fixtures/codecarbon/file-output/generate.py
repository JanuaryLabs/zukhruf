# /// script
# requires-python = "==3.12.9"
# dependencies = ["codecarbon==2.8.4", "pandas==3.1.0", "numpy==2.5.4", "rapidfuzz==3.14.6", "requests==2.34.2"]
# ///
# Makes expected.json of codecarbon-output.golden.test.ts with codecarbon
# 2.8.4's FileOutput and pandas 3.1.0:
# uv run packages/mteb/src/dependencies/fixtures/codecarbon/file-output/generate.py
#
# Each case starts in an empty folder, writes the files it names, and calls
# FileOutput(...).out(total, delta) for each step. It records the files of the
# folder after the steps, or the error of the step that raised and the files
# then. Never edit expected.json by hand: run this script again.
import importlib.metadata
import json
import logging
import os
import platform
import sys
import tempfile
from pathlib import Path

VERSIONS = {
    "codecarbon": "2.8.4",
    "pandas": "3.1.0",
    "numpy": "2.5.4",
    "rapidfuzz": "3.14.6",
    "requests": "2.34.2",
}
for name, version in VERSIONS.items():
    assert importlib.metadata.version(name) == version, (name, importlib.metadata.version(name))
assert platform.python_version() == "3.12.9", platform.python_version()

from codecarbon.external.logger import logger  # noqa: E402
from codecarbon.output_methods.emissions_data import EmissionsData  # noqa: E402
from codecarbon.output_methods.file import FileOutput  # noqa: E402

logger.setLevel(logging.ERROR)
HERE = Path(__file__).resolve().parent

# A record on private infrastructure without a GPU, as the tracker of this
# port gives it: gpu_count, gpu_model, longitude and latitude are None until
# the port reads them, and pue is the float 1.0, as the tracker sets it.
BASE = {
    "timestamp": "2026-11-30T12:00:00",
    "project_name": "codecarbon",
    "run_id": "0b4c6f0e-6a55-4d4b-9a51-3a1f0c1d2e3f",
    "experiment_id": "5b0fa12a-3dd7-45bb-9766-cc326314d9f1",
    "duration": 12.5,
    "emissions": 1.2345678901234567e-05,
    "emissions_rate": 9.876543209876543e-07,
    "cpu_power": 42.5,
    "gpu_power": 0.0,
    "ram_power": 6.0,
    "cpu_energy": 0.30000000000000004,
    "gpu_energy": 0.0,
    "ram_energy": 1 / 3,
    "energy_consumed": 1e-20,
    "country_name": "Canada",
    "country_iso_code": "CAN",
    "region": "quebec",
    "cloud_provider": "",
    "cloud_region": "",
    "os": "macOS-15.1-arm64-arm-64bit",
    "python_version": "3.12.9",
    "codecarbon_version": "2.8.4",
    "cpu_count": 8,
    "cpu_model": "Apple M1",
    "gpu_count": None,
    "gpu_model": None,
    "longitude": None,
    "latitude": None,
    "ram_total_size": 16.0,
    "tracking_mode": "machine",
    "on_cloud": "N",
    "pue": 1.0,
}
HEADER = ",".join(BASE)
LINE = os.linesep


def record(**changes):
    return {**BASE, **changes}


CASES = [
    {"name": "a new file has the header and the row", "steps": [["append", record()]]},
    {
        "name": "a cloud record quotes a field with a comma and a quote",
        "steps": [
            [
                "append",
                record(
                    on_cloud="Y",
                    cloud_provider="gcp",
                    cloud_region="europe-west1",
                    cpu_model='Intel(R) Xeon(R), "Gold"',
                    gpu_count=1,
                    gpu_model="Apple M1",
                    longitude=-73.5,
                    latitude=45.5,
                    duration=1e16,
                ),
            ]
        ],
    },
    {
        "name": "append writes the rows again under one header",
        "steps": [["append", record()], ["append", record(run_id="r2", duration=3.0, cpu_count=4)]],
    },
    {
        "name": "an int after NaN in a column is written as a float",
        "steps": [["append", record()], ["append", record(run_id="r2", gpu_count=1, longitude=2.5)]],
    },
    {
        "name": "a None after ints keeps the ints",
        "steps": [["append", record(gpu_count=2)], ["append", record(run_id="r2")]],
    },
    {
        "name": "a file with another header moves to a backup",
        "files": {"emissions.csv": "timestamp,emissions" + LINE + "x,1" + LINE, "emissions.csv.bak": "old" + LINE},
        "steps": [["append", record()]],
    },
    {
        "name": "a file of a header and no row raises IndexError",
        "files": {"emissions.csv": HEADER + LINE},
        "steps": [["append", record()]],
    },
    {
        "name": "pandas reads the fields of an existing file",
        "files": {
            "emissions.csv": HEADER
            + LINE
            + ",".join(
                {
                    **{key: "" for key in BASE},
                    "timestamp": "2026-01-01T00:00:00",
                    "project_name": "2.10",
                    "run_id": "007",
                    "experiment_id": "NA",
                    "duration": "1e3",
                    "emissions": ".5",
                    "cpu_count": "True",
                    "region": "TRUE",
                    "cpu_model": '"a,b"',
                    "on_cloud": "N",
                    "pue": "+1",
                }.values()
            )
            + LINE
            + LINE
        },
        "steps": [["append", record()]],
    },
    {
        "name": "update adds the row of a new run",
        "steps": [["update", record()], ["update", record(run_id="r2")]],
    },
    {
        "name": "update raises for the one row of the run",
        "steps": [["update", record()], ["update", record(duration=99.0)]],
    },
    {
        "name": "update appends when the run has two rows",
        "steps": [["append", record()], ["append", record()], ["update", record(duration=99.0)]],
    },
]


def folder_files(folder):
    return {path.name: path.read_text() for path in sorted(Path(folder).iterdir())}


results = []
for case in CASES:
    with tempfile.TemporaryDirectory() as folder:
        for name, text in case.get("files", {}).items():
            Path(folder, name).write_text(text)
        outcome = {}
        for mode, data in case["steps"]:
            total = EmissionsData(**data)
            try:
                FileOutput("emissions.csv", folder, mode).out(total, total)
            except Exception as error:  # noqa: BLE001
                outcome = {"error": type(error).__name__, "message": str(error)}
                break
        results.append({**case, **outcome, "result": folder_files(folder)})

generator = (
    f"codecarbon {VERSIONS['codecarbon']}, pandas {VERSIONS['pandas']}, numpy {VERSIONS['numpy']}, "
    f"CPython {platform.python_version()}"
)
(HERE / "expected.json").write_text(
    json.dumps({"generator": generator, "cases": results}, ensure_ascii=False, indent=1) + "\n",
    encoding="utf-8",
)
print(f"{generator}: {len(results)} cases", file=sys.stderr)
