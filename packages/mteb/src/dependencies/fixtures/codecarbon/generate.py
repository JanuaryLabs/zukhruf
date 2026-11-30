# /// script
# requires-python = "==3.12.9"
# dependencies = ["codecarbon==2.8.4", "pandas==3.1.0", "numpy==2.5.4", "rapidfuzz==3.14.6", "requests==2.34.2"]
# ///
# Makes expected.json of codecarbon.golden.test.ts with codecarbon 2.8.4, the
# version that MTEB 2.26.28's pin codecarbon<3 installs:
# uv run packages/mteb/src/dependencies/fixtures/codecarbon/generate.py
#
# It writes the sha256 of codecarbon's six data files, the tables that pandas
# reads from the two CSV files, the units, the emissions of each country, each
# region of the USA and Canada and each GCP region, the CPU region of a GCP
# zone and the cloud of each metadata answer, the TDP of each name of the CPU
# table and of CPU model strings, the readings of RAPL files and the power that
# powermetrics logs give, the power of RAM, the GeoMetadata of geojs answers,
# the country and region of each GCP region, platform.platform() of uname
# facts, and the EmissionsData that _prepare_emissions_data builds from fixed
# tracker state. No call goes to the network, to sudo or to the lock.
# Never edit expected.json by hand: run this script again.
import hashlib
import importlib.metadata
import json
import math
import platform
import sys
import tempfile
from pathlib import Path
from unittest import mock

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

import codecarbon  # noqa: E402
from codecarbon.core import cpu  # noqa: E402
from codecarbon.core.emissions import Emissions  # noqa: E402
from codecarbon.core.powermetrics import ApplePowermetrics  # noqa: E402
from codecarbon.core.rapl import RAPLFile  # noqa: E402
from codecarbon.core.units import Energy, Power, Time  # noqa: E402
from codecarbon import emissions_tracker  # noqa: E402
from codecarbon.emissions_tracker import EmissionsTracker  # noqa: E402
from codecarbon.external import geography  # noqa: E402
from codecarbon.external.geography import CloudMetadata, GeoMetadata  # noqa: E402
from codecarbon.external.hardware import CPU, RAM  # noqa: E402
from codecarbon.input import DataSource  # noqa: E402

HERE = Path(__file__).resolve().parent
DATA = Path(codecarbon.__file__).parent / "data"
FILES = [
    "private_infra/global_energy_mix.json",
    "private_infra/carbon_intensity_per_source.json",
    "private_infra/2016/usa_emissions.json",
    "private_infra/2016/canada_energy_mix.json",
    "cloud/impact.csv",
    "hardware/cpu_power.csv",
]


# JSON has no NaN or infinity: they go as strings.
def number(value):
    value = float(value)
    return value if math.isfinite(value) else repr(value)


def outcome(call):
    try:
        value = call()
    except Exception as error:  # noqa: BLE001
        return {"error": type(error).__name__, "message": str(error)}
    return {"value": None if value is None else number(value)}


source = DataSource()
emissions = Emissions(source, None)

# The tables that pandas reads. TDP is a column of strings, because four rows
# hold values such as 27.29.5.
cpu_table = source.get_cpu_power_data()
assert str(cpu_table["TDP"].dtype) == "str", cpu_table["TDP"].dtype
assert not cpu_table.isna().any().any()
impact = source.get_cloud_emissions_data()
assert str(impact["impact"].dtype) == "int64", impact["impact"].dtype

# Units.
UNIT_CASES = [(0, 0), (42.5, 1.0), (18, 3600), (60.5, 12.345678), (85 * 0.5, 0.1), (1e-3, 1e6)]
units = {
    "energy_from_watts_and_seconds": [
        [w, s, Energy.from_power_and_time(power=Power.from_watts(w), time=Time.from_seconds(s)).kWh]
        for w, s in UNIT_CASES
    ],
    "from_ujoules": [[uj, Energy.from_ujoules(uj).kWh] for uj in [0, 1, 123456789, 262143328850, 1e15]],
}

# Emissions of private infrastructure. The region of GeoMetadata from geojs
# is never None, so each case has one.
KWH = 0.123456789
geo_cases = [[iso, ""] for iso in json.loads((DATA / FILES[0]).read_text())]
geo_cases += [["USA", region] for region in json.loads((DATA / FILES[2]).read_text())]
geo_cases += [["CAN", region] for region in json.loads((DATA / FILES[3]).read_text())]
geo_cases += [
    ["usa", "New York"],
    ["Can", "Quebec"],
    ["USA", "atlantis"],
    ["CAN", "atlantis"],
    ["XXX", "somewhere"],
    ["fra", "Île-de-France"],
]
private_infra = [
    [iso, region, emissions.get_private_infra_emissions(Energy(KWH), GeoMetadata(country_iso_code=iso, region=region))]
    for iso, region in geo_cases
]


# Emissions on GCP, as _prepare_emissions_data of EmissionsTracker takes
# them: geo is None on a cloud, and the country name must exist.
def cloud_emissions(region):
    cloud = CloudMetadata(provider="gcp", region=region)
    value = emissions.get_cloud_emissions(Energy(KWH), cloud, None)
    emissions.get_cloud_country_name(cloud)
    return value


cloud = [[region, outcome(lambda region=region: cloud_emissions(region))] for region in list(impact["region"]) + ["me-central1", "mars-north1"]]

# The cloud of each answer of the metadata servers.
METADATA = [
    None,
    {"provider": "AWS", "metadata": {}},
    {"provider": "AWS", "metadata": {"region": "eu-west-3"}},
    {"provider": "Azure", "metadata": {"compute": {"location": "westeurope"}}},
    {"provider": "GCP", "metadata": {"zone": "projects/705208488469/zones/us-central1-a"}},
    {"provider": "GCP", "metadata": {"zone": "projects/1/zones/europe-west10-b"}},
    {"provider": "GCP", "metadata": {"zone": "projects/1/zones/northamerica-northeast2-c"}},
    {"provider": "GCP", "metadata": {"zone": "nothing here"}},
    {"provider": "GCP", "metadata": {}},
    {"provider": "AWS", "metadata": ["region"]},
    {"provider": "Azure", "metadata": {"compute": []}},
    {"provider": "Azure", "metadata": {}},
]


def cloud_of(details):
    with mock.patch.object(geography, "get_env_cloud_details", return_value=details):
        found = CloudMetadata.from_utils()
    return {"provider": found.provider, "region": found.region}


def cloud_outcome(details):
    try:
        return {"value": cloud_of(details)}
    except Exception as error:  # noqa: BLE001
        return {"error": type(error).__name__, "message": str(error)}


clouds = [[details, cloud_outcome(details)] for details in METADATA]

# The TDP of each name of the table, and of CPU model strings.
tdp = object.__new__(cpu.TDP)
registry = [outcome(lambda name=name: tdp._get_cpu_power_from_registry(name)) for name in cpu_table["Name"]]
MODELS = [
    "Intel(R) Core(TM) i7-8700K CPU @ 3.70GHz",
    "Intel(R) Core(TM) i7-6700HQ CPU @ 2.60GHz",
    "Intel(R) Xeon(R) CPU E5-2686 v4 @ 2.30GHz",
    "Intel(R) Xeon(R) Platinum 8259CL CPU @ 2.50GHz",
    "Intel(R) Celeron(R) 1000A",
    "Intel(R) Core(TM) i9-14900K",
    "Intel(R) Core(TM) Ultra 7 155H",
    "Intel Core i7-8700K CPU @ 3.70GHz",
    "INTEL CORE I7-8700K",
    "intel_core_i7-8700k",
    "İntel Core i7-8700K",
    "Intel Core i3-11100HE",
    "Intel Xeon Silver 4208",
    "Intel Atom E625CT",
    "AMD Ryzen 9 5950X 16-Core Processor",
    "AMD Ryzen 7 PRO 4750U with Radeon Graphics",
    "AMD EPYC 7R13 Processor",
    "AMD Ryzen 5 3580U Microsoft Surface® Edition",
    "Apple M1",
    "Apple M1 Pro",
    "Apple M1 Max",
    "Apple M2",
    "Apple M3 Max",
    "Apple M4 Pro",
    "Neoverse-N1",
    "ARMv8 Processor rev 1 (v8l)",
    "1075T",
    "1075t",
    "Gen A10-8700P APU(R)",
    "Intel",
    "Core i7",
    "(R)",
    " CPU @ 3GHz",
    "x",
    "",
]


def cpu_watts(model):
    with mock.patch.object(cpu, "detect_cpu_model", return_value=model):
        found = cpu.TDP()
    return CPU.from_utils(".", "constant", found.model, found.tdp).total_power().W


models = [
    [model, outcome(lambda model=model: tdp._get_cpu_power_from_registry(model)) if model else None, outcome(lambda model=model: cpu_watts(model))]
    for model in MODELS
]

# RAPL files: the max range, the reading at start and the readings of two
# deltas. The power of a RAPL file is not ported: only the energy reaches the
# emissions.
RAPL_CASES = [
    ["262143328850\n", ["1000000\n", "3500000\n", "3600000\n"]],
    ["262143328850\n", ["262143000000\n", "500000\n", "900000\n"]],
    [" 65532610987 ", ["42", "42", "65532610987"]],
    ["262143328850\n", ["7\n", "9\n", "8\n"]],
]
rapl = []
rapl_power = []
with tempfile.TemporaryDirectory() as folder:
    for max_text, readings in RAPL_CASES:
        energy, max_energy = Path(folder, "energy_uj"), Path(folder, "max_energy_range_uj")
        max_energy.write_text(max_text)
        energy.write_text(readings[0])
        file = RAPLFile(name="package-0", path=str(energy), max_path=str(max_energy))
        file.start()
        deltas = []
        for reading in readings[1:]:
            energy.write_text(reading)
            file.delta(Time(1.0))
            deltas.append(file.energy_delta.kWh)
            rapl_power.append(file.power.W)
        rapl.append([max_text, readings, deltas])

# Logs of powermetrics.
LOGS = [
    "CPU Power: 1234 mW\nGPU Power: 56 mW\nCPU Power: 4321 mW\nGPU Power: 0 mW\n",
    "*** Sampled system activity ***\nCPU Power: 999 mW\nGPU Power: 1 mW\nANE Power: 7 mW\nCPU Power: 1001 mW\nCombined Power (CPU + GPU + ANE): 2000 mW\n",
    "CPU Power: ٣٤ mW\nGPU Power: 12 mW\n",
    "CPU Power: 12.5 mW\nCPU Power: 3 W\n",
    "",
]
powermetrics = []
with tempfile.TemporaryDirectory() as folder:
    for log in LOGS:
        Path(folder, "powermetrics_log.txt").write_text(log)
        reader = object.__new__(ApplePowermetrics)
        reader._log_file_path = str(Path(folder, "powermetrics_log.txt"))
        reader._interval = 100
        reader._log_values = lambda: None
        details = reader.get_details()
        powermetrics.append([log, number(details["CPU Power"]), number(details["GPU Power"])])

# The power of RAM in machine mode for a total memory, in kW.
ram_power = []
for gb in [48.0, 16.0, 7.6, 0.0, 1 / 3]:
    with mock.patch.object(RAM, "machine_memory_GB", new_callable=mock.PropertyMock, return_value=gb):
        ram_power.append([gb, RAM(tracking_mode="machine").total_power().kW])


# The GeoMetadata that from_geo_js makes of a geojs answer. A backup marks
# the answers that send it to ip-api, which fails here, so the default of
# Canada follows.
def geo_fields(geo):
    return {
        "country_iso_code": geo.country_iso_code,
        "country_name": geo.country_name,
        "region": geo.region,
        "latitude": geo.latitude,
        "longitude": geo.longitude,
        "country_2letter_iso_code": geo.country_2letter_iso_code,
    }


GEOJS = [
    {"country_code3": "fra", "country": "France", "region": "Île-de-France", "latitude": "48.8582", "longitude": "2.3387", "country_code": "fr"},
    {"country_code3": "USA", "country": "United States", "region": "New York", "latitude": 40.7, "longitude": -74.0, "country_code": "US"},
    {"country_code3": "JOR", "country": "Jordan", "latitude": "31.95", "longitude": "35.93", "country_code": ""},
    {"country_code3": "CAN", "country": "Canada", "region": "Quebec", "latitude": 46, "longitude": -71},
    {"country": "France", "region": "x", "latitude": "1", "longitude": "2"},
    {"country_code3": "FRA", "region": "x", "latitude": "1", "longitude": "2"},
    {"country_code3": "FRA", "country": "France", "region": "x", "latitude": "north", "longitude": "2"},
    {"country_code3": "FRA", "country": "France", "region": "x", "longitude": "2"},
    {"country_code3": 7, "country": "France", "region": "x", "latitude": "1", "longitude": "2"},
    [],
]


def geojs_outcome(answer):
    calls = []

    def get(url, timeout):
        calls.append(url)
        if "geojs" not in url:
            raise OSError("offline")
        response = mock.Mock()
        response.json.return_value = answer
        return response

    with mock.patch("requests.get", side_effect=get):
        geo = GeoMetadata.from_geo_js("https://get.geojs.io/v1/ip/geo.json")
    return {"backup": geo_fields(geo)} if len(calls) > 1 else {"value": geo_fields(geo)}


geojs = [[answer, geojs_outcome(answer)] for answer in GEOJS]


# The country name, ISO code and region of each GCP region; NaN is null.
def nan_none(value):
    return None if isinstance(value, float) and math.isnan(value) else value


def geography_of(region):
    cloud = CloudMetadata(provider="gcp", region=region)
    return {
        "country_name": nan_none(emissions.get_cloud_country_name(cloud)),
        "country_iso_code": nan_none(emissions.get_cloud_country_iso_code(cloud)),
        "region": nan_none(emissions.get_cloud_geo_region(cloud)),
    }


def geography_outcome(region):
    try:
        return {"value": geography_of(region)}
    except Exception as error:  # noqa: BLE001
        return {"error": type(error).__name__, "message": str(error)}


cloud_geography = [[region, geography_outcome(region)] for region in list(impact["region"]) + ["mars-north1"]]


# platform.platform() of uname facts: system, release, machine, processor,
# the ProductVersion of mac_ver and libc_ver.
PLATFORMS = [
    ["Darwin", "27.2.0", "arm64", "arm", "27.2", ""],
    ["Darwin", "24.6.0", "x86_64", "i386", "15.6.1", ""],
    ["Darwin", "24.6.0", "arm64", "arm", "", ""],
    ["Linux", "6.8.0-49-generic", "x86_64", "x86_64", "", "glibc2.39"],
    ["Linux", "6.10.14-linuxkit", "aarch64", "unknown", "", "glibc2.36"],
    ["Linux", "5.15.0", "x86_64", "", "", ""],
    ["FreeBSD", "14.1-RELEASE", "amd64", "amd64", "", ""],
    ["Linux", "6.1 (custom)", "x86_64", "AMD Ryzen: 9", "", "glibc2.31"],
]


def platform_of(system, release, machine, processor, mac_release, libc):
    libc_name, libc_version = ("glibc", libc[len("glibc") :]) if libc else ("", "")
    with (
        mock.patch.object(platform, "uname", return_value=(system, "host", release, "#1", machine, processor)),
        mock.patch.object(platform, "mac_ver", return_value=(mac_release, ("", "", ""), "")),
        mock.patch.object(platform, "libc_ver", return_value=(libc_name, libc_version)),
        mock.patch.object(platform, "architecture", return_value=("64bit", "")),
        mock.patch.object(platform, "_platform_cache", {}),
    ):
        return platform.platform()


platforms = [[facts, platform_of(*facts)] for facts in PLATFORMS]


# The EmissionsData of _prepare_emissions_data on fixed tracker state: the
# energies in kWh, the powers in kW, the place, the conf, the start and the
# perf_counter and datetime.now of the call.
class FixedNow(emissions_tracker.datetime):
    moment = None

    @classmethod
    def now(cls, tz=None):
        return cls.moment


CONF = {
    "os": "macOS-27.2-arm64-arm-64bit",
    "python_version": "26.0.0",
    "codecarbon_version": codecarbon.__version__,
    "cpu_count": 14,
    "cpu_model": "Apple M4 Pro",
    "gpu_count": None,
    "gpu_model": None,
    "ram_total_size": 48.0,
    "tracking_mode": "machine",
}
TOTALS = {
    "energy": 0.0123456789,
    "cpu_energy": 0.0071,
    "gpu_energy": 0.0,
    "ram_energy": 0.0052456789,
    "cpu_power": 0.0425,
    "gpu_power": 0.0,
    "ram_power": 0.018,
}
FRANCE = {"country_iso_code": "FRA", "country_name": "France", "region": "île-de-france", "latitude": 48.8582, "longitude": 2.3387, "country_2letter_iso_code": "FR"}
NEW_YORK = {"country_iso_code": "USA", "country_name": "United States", "region": "new york", "latitude": 40.7, "longitude": -74.0, "country_2letter_iso_code": None}
DATA_CASES = [
    {"now": [2026, 11, 30, 19, 5, 7], "start": 100.0, "perf": 1342.5, "project": "codecarbon", "run_id": "6f1c2b9a-0000-4000-8000-000000000001", "experiment_id": "5b0fa12a-3dd7-45bb-9766-cc326314d9f1", "totals": TOTALS, "geo": FRANCE, "cloud": None, "conf": CONF},
    {"now": [2027, 1, 2, 3, 4, 5], "start": 0.25, "perf": 15.75, "project": "mteb", "run_id": "eval-2026-11-30T19:05:07", "experiment_id": "x", "totals": {**TOTALS, "gpu_energy": 0.001, "gpu_power": 0.0031}, "geo": NEW_YORK, "cloud": None, "conf": {**CONF, "gpu_count": 1, "gpu_model": "Apple M4 Pro"}},
    {"now": [2026, 6, 1, 0, 0, 0], "start": 10.0, "perf": 70.0, "project": "codecarbon", "run_id": "r", "experiment_id": "e", "totals": TOTALS, "geo": None, "cloud": "europe-west2", "conf": {**CONF, "os": "Linux-6.8.0-x86_64-with-glibc2.39", "cpu_model": "Intel(R) Xeon(R) CPU @ 2.20GHz", "cpu_count": 8, "ram_total_size": 31.35}},
    {"now": [2026, 6, 1, 0, 0, 0], "start": 10.0, "perf": 70.0, "project": "codecarbon", "run_id": "r", "experiment_id": "e", "totals": TOTALS, "geo": None, "cloud": "us-central1", "conf": CONF},
    {"now": [2026, 6, 1, 0, 0, 0], "start": 10.0, "perf": 10.0, "project": "codecarbon", "run_id": "r", "experiment_id": "e", "totals": TOTALS, "geo": FRANCE, "cloud": None, "conf": CONF},
    {"now": [2026, 6, 1, 0, 0, 0], "start": 10.0, "perf": 70.0, "project": "codecarbon", "run_id": "r", "experiment_id": "e", "totals": TOTALS, "geo": None, "cloud": "mars-north1", "conf": CONF},
]


def prepared(case):
    tracker = object.__new__(EmissionsTracker)
    tracker._start_time = case["start"]
    tracker._emissions = emissions
    tracker._project_name = case["project"]
    tracker.run_id = case["run_id"]
    tracker._experiment_id = case["experiment_id"]
    totals = case["totals"]
    tracker._total_energy = Energy(totals["energy"])
    tracker._total_cpu_energy = Energy(totals["cpu_energy"])
    tracker._total_gpu_energy = Energy(totals["gpu_energy"])
    tracker._total_ram_energy = Energy(totals["ram_energy"])
    tracker._cpu_power = Power(totals["cpu_power"])
    tracker._gpu_power = Power(totals["gpu_power"])
    tracker._ram_power = Power(totals["ram_power"])
    tracker._pue = float(1.0)
    tracker._conf = dict(case["conf"])
    if case["geo"] is None:
        tracker._cloud = CloudMetadata(provider="gcp", region=case["cloud"])
        tracker._geo = None
    else:
        tracker._cloud = CloudMetadata(provider=None, region=None)
        geo = case["geo"]
        tracker._geo = GeoMetadata(
            country_iso_code=geo["country_iso_code"],
            country_name=geo["country_name"],
            region=geo["region"],
            latitude=geo["latitude"],
            longitude=geo["longitude"],
            country_2letter_iso_code=geo["country_2letter_iso_code"],
        )
        tracker._conf["longitude"] = geo["longitude"]
        tracker._conf["latitude"] = geo["latitude"]
    FixedNow.moment = emissions_tracker.datetime(*case["now"])
    with (
        mock.patch.object(emissions_tracker, "datetime", FixedNow),
        mock.patch.object(emissions_tracker.time, "perf_counter", return_value=case["perf"]),
    ):
        data = tracker._prepare_emissions_data()
    row = {field: nan_none(value) for field, value in vars(data).items()}
    assert type(row["pue"]) is float, row["pue"]
    return row


def prepared_outcome(case):
    try:
        return {"value": prepared(case)}
    except Exception as error:  # noqa: BLE001
        return {"error": type(error).__name__, "message": str(error)}


emissions_data = [[case, prepared_outcome(case)] for case in DATA_CASES]

generator = (
    f"codecarbon {VERSIONS['codecarbon']}, pandas {VERSIONS['pandas']}, numpy {VERSIONS['numpy']}, "
    f"rapidfuzz {VERSIONS['rapidfuzz']}, CPython {platform.python_version()}"
)
(HERE / "expected.json").write_text(
    json.dumps(
        {
            "generator": generator,
            "sha256": {file: hashlib.sha256((DATA / file).read_bytes()).hexdigest() for file in FILES},
            "cpu_table": [[name, value] for name, value in zip(cpu_table["Name"], cpu_table["TDP"], strict=True)],
            "impact_table": [
                [provider, region, int(value)]
                for provider, region, value in zip(impact["provider"], impact["region"], impact["impact"], strict=True)
            ],
            "units": units,
            "kwh": KWH,
            "private_infra": private_infra,
            "cloud": cloud,
            "clouds": clouds,
            "registry": registry,
            "models": models,
            "rapl": rapl,
            "powermetrics": powermetrics,
            "rapl_power": rapl_power,
            "ram_power": ram_power,
            "geojs": geojs,
            "cloud_geography": cloud_geography,
            "platforms": platforms,
            "emissions_data": emissions_data,
        },
        ensure_ascii=False,
        indent=1,
        allow_nan=False,
    )
    + "\n",
    encoding="utf-8",
)
print(f"{generator}: {len(private_infra)} places, {len(registry)} CPU names, {len(models)} models", file=sys.stderr)
