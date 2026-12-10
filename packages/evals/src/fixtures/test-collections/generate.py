# /// script
# requires-python = "==3.12.9"
# dependencies = [
#   "beir==2.2.0",
#   "pytrec-eval-terrier==0.5.11",
#   "ranx==0.3.21",
# ]
# [tool.uv]
# exclude-newer = "2026-12-10T00:00:00Z"
# ///
# Makes the fixture of the golden tests of Qrels, Run, RunSamples and
# TestCollection in ./ranking with the readers of the leaders:
# uv run packages/evals/src/fixtures/test-collections/generate.py
#
# The leaders read each file of inputs/ and written/, and expected.json holds
# what they read, under the file's path:
# - a TREC qrels file: pytrec_eval 0.5.11's parse_qrel, the reader that
#   feeds trec_eval's measures in Python, and ranx 0.3.21's Qrels.from_file.
# - ranx/qrels.json: ranx's Qrels.save writes the qrels of inputs/qrels.txt to
#   it, and Qrels.from_file reads it back.
# - a qrels JSON file: ranx's Qrels.from_file.
# - a BEIR folder: BEIR 2.2.0's GenericDataLoader(folder).load("test"): its
#   corpus, its queries and its qrels.
# - a folder with qrels.json: GenericDataLoader's corpus and queries readers
#   and ranx's Qrels.from_file of qrels.json, the TestCollection layout of
#   ranking ADR 0010.
# - a TREC run file: trec_eval at TREC_EVAL_COMMIT, which this script
#   downloads with curl, checks against TREC_EVAL_SHA256 and builds with
#   make (a C compiler is needed). trec_eval prints no order, so its order comes from
#   its recip_rank: for the i-th document of each query of RUN_DOCUMENTS, a
#   qrels that judges only that document relevant gives 1 / its rank. Its
#   num_ret gives the count of each query, and its runid the name. A file of
#   6 fields on each line is also read by pytrec_eval's parse_run and ranx's
#   Run.from_file.
# - inputs/sets: trec_eval -q of the run against the qrels without -c (the
#   intersection) and with -c (the complete set), each query's value and
#   the mean ("all") of each measure of SET_MEASURES, as trec_eval prints
#   them, to 4 decimals.
# written/ holds the files that the TypeScript writers of ./ranking write from
# the inputs (Qrels.toTrec and toJson of inputs/qrels.txt, TestCollection.write
# of inputs/beir in both layouts, Run.toTrec of inputs/run.txt), and the
# golden tests assert their bytes. A
# change of a writer changes those files: copy the new bytes there and run
# this script again.
#
# A mapping is a list of [key, value] pairs, so its order and the JSON type of
# each key survive: BEIR's generic loader keeps a number _id as a number. A
# document of a corpus stays BEIR's dict { text, title }.
# Never edit expected.json by hand: run this script again.
import hashlib
import importlib.metadata
import json
import platform
import subprocess
import tarfile
import tempfile
from pathlib import Path

import pytrec_eval
from beir.datasets.data_loader import GenericDataLoader
from ranx import Qrels, Run

assert platform.python_version() == "3.12.9", platform.python_version()
for name, version in {
    "beir": "2.2.0",
    "pytrec-eval-terrier": "0.5.11",
    "ranx": "0.3.21",
}.items():
    assert importlib.metadata.version(name) == version, (name, importlib.metadata.version(name))

HERE = Path(__file__).resolve().parent
TREC_EVAL_COMMIT = "5a3423cf19024371c2ca8c666ac70d83b4a36b71"
TREC_EVAL_SHA256 = "cd60fc4f6fce0d13c919df27f15e77b6baf5c5c05b01b44cdc68ae75c2f1ed1c"
# The documents of each query of inputs/run.txt, as the file lists them.
RUN_DOCUMENTS = {
    "q1": ["d1", "d2", "d3", "d10"],
    "q2": ["b", "caf\u00e9", "cafe", "a"],
    "q10": ["z", "y"],
}
SET_MEASURES = ["map", "recip_rank", "P.5", "recall.5", "ndcg_cut.5"]


def pairs(mapping):
    return [[key, pairs(value) if isinstance(value, dict) else value] for key, value in mapping.items()]


def ranx_pairs(qrels: Qrels):
    return [[query, [[document, int(grade)] for document, grade in documents.items()]] for query, documents in qrels.to_dict().items()]


def trec(path: Path):
    with path.open(encoding="utf-8") as lines:
        parsed = pytrec_eval.parse_qrel(lines)
    return {
        "pytrec_eval": pairs(parsed),
        "ranx": ranx_pairs(Qrels.from_file(str(path), kind="trec")),
    }


def beir(folder: Path):
    corpus, queries, qrels = GenericDataLoader(data_folder=str(folder)).load(split="test")
    return {"corpus": list(corpus.items()), "queries": pairs(queries), "qrels": pairs(qrels)}


def json_layout(folder: Path):
    loader = GenericDataLoader(data_folder=str(folder))
    loader._load_corpus()
    loader._load_queries()
    return {
        "corpus": list(loader.corpus.items()),
        "queries": pairs(loader.queries),
        "qrels": ranx_pairs(Qrels.from_file(str(folder / "qrels.json"), kind="json")),
    }


def build_trec_eval(folder: Path) -> Path:
    url = f"https://github.com/usnistgov/trec_eval/archive/{TREC_EVAL_COMMIT}.tar.gz"
    archive = folder / "trec_eval.tar.gz"
    # curl reads the system's certificates, which the Python that uv
    # downloads may not find; the hash below checks the bytes either way.
    subprocess.run(["curl", "-sSfL", "-o", str(archive), url], check=True)
    digest = hashlib.sha256(archive.read_bytes()).hexdigest()
    assert digest == TREC_EVAL_SHA256, digest
    with tarfile.open(archive) as tar:
        tar.extractall(folder, filter="data")
    source = folder / f"trec_eval-{TREC_EVAL_COMMIT}"
    subprocess.run(["make"], cwd=source, check=True, capture_output=True)
    return source / "trec_eval"


def trec_eval(binary: Path, *arguments) -> list[list[str]]:
    printed = subprocess.run(
        [str(binary), *map(str, arguments)], check=True, capture_output=True, text=True
    ).stdout
    return [line.split("\t") for line in printed.splitlines()]


def trec_eval_run(binary: Path, path: Path, folder: Path):
    ranks = {query: {} for query in RUN_DOCUMENTS}
    for place in range(max(map(len, RUN_DOCUMENTS.values()))):
        qrels = folder / f"qrels-{place}.txt"
        qrels.write_text(
            "".join(
                f"{query} 0 {documents[place]} 1\n"
                for query, documents in RUN_DOCUMENTS.items()
                if place < len(documents)
            ),
            encoding="utf-8",
        )
        for measure, query, value in trec_eval(binary, "-q", "-m", "recip_rank", qrels, path):
            if query != "all":
                ranks[query][RUN_DOCUMENTS[query][place]] = round(1 / float(value))
    every = folder / "qrels-every.txt"
    every.write_text(
        "".join(f"{query} 0 {documents[0]} 1\n" for query, documents in RUN_DOCUMENTS.items()),
        encoding="utf-8",
    )
    printed = trec_eval(binary, "-q", "-m", "num_ret", "-m", "runid", every, path)
    return {
        "runid": next(value for measure, _, value in printed if measure.strip() == "runid"),
        "num_ret": [[query, int(value)] for measure, query, value in printed if measure.strip() == "num_ret" and query != "all"],
        "ranked": [[query, sorted(ranked, key=ranked.get)] for query, ranked in ranks.items()],
    }


def trec_eval_sets(binary: Path, complete: bool):
    measures = [argument for measure in SET_MEASURES for argument in ("-m", measure)]
    flags = ["-c"] if complete else []
    scores = {}
    for measure, query, value in trec_eval(binary, "-q", *flags, *measures, HERE / "inputs" / "sets" / "qrels.txt", HERE / "inputs" / "sets" / "run.txt"):
        scores.setdefault(query, []).append([measure.strip(), float(value)])
    return list(scores.items())


def run_leaders(path: Path):
    with path.open(encoding="utf-8") as lines:
        parsed = pytrec_eval.parse_run(lines)
    run = Run.from_file(str(path), kind="trec")
    return {"pytrec_eval": pairs(parsed), "ranx": {"name": run.name, "run": pairs(run.to_dict())}}


ranx_saved = HERE / "ranx" / "qrels.json"
ranx_saved.parent.mkdir(exist_ok=True)
Qrels.from_file(str(HERE / "inputs" / "qrels.txt"), kind="trec").save(str(ranx_saved), kind="json")

build = tempfile.TemporaryDirectory()
binary = build_trec_eval(Path(build.name))

expected = {
    "versions": {
        name: importlib.metadata.version(name) for name in ("beir", "pytrec-eval-terrier", "ranx")
    },
    "trec_eval": TREC_EVAL_COMMIT,
    "inputs/qrels.txt": trec(HERE / "inputs" / "qrels.txt"),
    "ranx/qrels.json": ranx_pairs(Qrels.from_file(str(ranx_saved), kind="json")),
    "inputs/beir": beir(HERE / "inputs" / "beir"),
    "written/qrels.txt": trec(HERE / "written" / "qrels.txt"),
    "written/qrels.json": ranx_pairs(Qrels.from_file(str(HERE / "written" / "qrels.json"), kind="json")),
    "written/beir": beir(HERE / "written" / "beir"),
    "written/json": json_layout(HERE / "written" / "json"),
    "inputs/run.txt": {"trec_eval": trec_eval_run(binary, HERE / "inputs" / "run.txt", Path(build.name))},
    "written/run.txt": {
        "trec_eval": trec_eval_run(binary, HERE / "written" / "run.txt", Path(build.name)),
        **run_leaders(HERE / "written" / "run.txt"),
    },
    "inputs/sets": {
        "intersection": trec_eval_sets(binary, complete=False),
        "complete": trec_eval_sets(binary, complete=True),
    },
}
build.cleanup()
(HERE / "expected.json").write_text(json.dumps(expected, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
