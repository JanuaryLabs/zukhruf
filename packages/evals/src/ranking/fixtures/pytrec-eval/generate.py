# /// script
# requires-python = "==3.12.9"
# dependencies = ["numpy==2.5.4", "pytrec-eval-terrier==0.5.11"]
# ///
# Makes the fixture of the golden test of ./ranking with pytrec_eval:
# uv run packages/evals/src/ranking/fixtures/pytrec-eval/generate.py
#
# The inputs are the 44 cases of @zukhruf/mteb's
# src/evaluators/fixtures/retrieval-metrics.json (random qrels and runs:
# graded, negative and unjudged relevance, ties, scores that collide as
# float32, unsorted cutoffs), copied here so the test of this package reads
# no file of another package. expected.json holds, for each case:
# - qrels and run: the pairs of mteb's fixture, in their order.
# - k: the cutoffs of the case, in mteb's order.
# - queries: each query that pytrec_eval evaluates (in the run and in the
#   qrels), in the order of the run, with ndcg_cut, recall, P and map_cut at
#   each cutoff, map and recip_rank, as RelevanceEvaluator.evaluate gives
#   them.
# - means: the mean of each measure over those queries as MTEB and BEIR
#   take it, sum(values) / len(values) with CPython's sum. pytrec_eval's
#   compute_aggregated_measure takes numpy's mean, a plain sum for fewer than
#   8 queries, so its mean differs from this one in the last bit for 76 of
#   the 680 means (27 of the 44 cases), measured 2026-11-30.
# Never edit expected.json by hand: run this script again.
import importlib.metadata
import json
import platform
import sys
from pathlib import Path

VERSIONS = {"numpy": "2.5.4", "pytrec-eval-terrier": "0.5.11"}
for name, version in VERSIONS.items():
    assert importlib.metadata.version(name) == version, (name, importlib.metadata.version(name))
assert platform.python_version() == "3.12.9", platform.python_version()

import pytrec_eval

HERE = Path(__file__).resolve().parent
MTEB = HERE.parents[4] / "mteb" / "src" / "evaluators" / "fixtures" / "retrieval-metrics.json"

cases = []
for golden in json.loads(MTEB.read_text(encoding="utf-8"))["cases"]:
    qrels = {query: dict(documents) for query, documents in golden["qrels"]}
    run = {query: dict(documents) for query, documents in golden["run"]}
    cutoffs = ",".join(str(k) for k in golden["k"])
    evaluator = pytrec_eval.RelevanceEvaluator(
        qrels,
        {f"ndcg_cut.{cutoffs}", f"recall.{cutoffs}", f"P.{cutoffs}", f"map_cut.{cutoffs}", "map", "recip_rank"},
    )
    evaluation = evaluator.evaluate(run)
    names = [f"{measure}_{k}" for measure in ("ndcg_cut", "recall", "P", "map_cut") for k in golden["k"]]
    names += ["map", "recip_rank"]
    queries = [[query, {name: evaluation[query][name] for name in names}]
               for query in run if query in evaluation]
    values = {name: [measures[name] for _, measures in queries] for name in names}
    cases.append({"qrels": golden["qrels"], "run": golden["run"], "k": golden["k"], "queries": queries,
                  "means": {name: sum(values[name]) / len(values[name]) for name in names}})

generator = (f"generate.py: pytrec_eval {VERSIONS['pytrec-eval-terrier']}, numpy {VERSIONS['numpy']}, "
             f"CPython {platform.python_version()}, inputs of @zukhruf/mteb's fixtures/retrieval-metrics.json")
(HERE / "expected.json").write_text(
    json.dumps({"generator": generator, "cases": cases}, ensure_ascii=False) + "\n",
    encoding="utf-8",
)
print(f"{generator}: {len(cases)} cases, {sum(len(case['queries']) for case in cases)} queries", file=sys.stderr)
