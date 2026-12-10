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
# Makes the fixture of the golden tests of Qrels and TestCollection in
# ./ranking with the readers of the leaders:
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
#   ranking's design ADR 0008.
# written/ holds the files that the TypeScript writers of ./ranking write from
# the inputs (Qrels.toTrec and toJson of inputs/qrels.txt, TestCollection.write
# of inputs/beir in both layouts), and the golden tests assert their bytes. A
# change of a writer changes those files: copy the new bytes there and run
# this script again.
#
# A mapping is a list of [key, value] pairs, so its order and the JSON type of
# each key survive: BEIR's generic loader keeps a number _id as a number. A
# document of a corpus stays BEIR's dict { text, title }.
# Never edit expected.json by hand: run this script again.
import importlib.metadata
import json
import platform
from pathlib import Path

import pytrec_eval
from beir.datasets.data_loader import GenericDataLoader
from ranx import Qrels

assert platform.python_version() == "3.12.9", platform.python_version()
for name, version in {
    "beir": "2.2.0",
    "pytrec-eval-terrier": "0.5.11",
    "ranx": "0.3.21",
}.items():
    assert importlib.metadata.version(name) == version, (name, importlib.metadata.version(name))

HERE = Path(__file__).resolve().parent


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


ranx_saved = HERE / "ranx" / "qrels.json"
ranx_saved.parent.mkdir(exist_ok=True)
Qrels.from_file(str(HERE / "inputs" / "qrels.txt"), kind="trec").save(str(ranx_saved), kind="json")

expected = {
    "versions": {
        name: importlib.metadata.version(name) for name in ("beir", "pytrec-eval-terrier", "ranx")
    },
    "inputs/qrels.txt": trec(HERE / "inputs" / "qrels.txt"),
    "ranx/qrels.json": ranx_pairs(Qrels.from_file(str(ranx_saved), kind="json")),
    "inputs/beir": beir(HERE / "inputs" / "beir"),
    "written/qrels.txt": trec(HERE / "written" / "qrels.txt"),
    "written/qrels.json": ranx_pairs(Qrels.from_file(str(HERE / "written" / "qrels.json"), kind="json")),
    "written/beir": beir(HERE / "written" / "beir"),
    "written/json": json_layout(HERE / "written" / "json"),
}
(HERE / "expected.json").write_text(json.dumps(expected, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
