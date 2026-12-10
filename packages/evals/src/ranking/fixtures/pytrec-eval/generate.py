# /// script
# requires-python = "==3.12.9"
# dependencies = ["numpy==2.5.4", "pip==26.3", "setuptools==84.2.1"]
# ///
# Makes the fixture of the golden test of ./ranking with pytrec_eval 0.5.11
# built against trec_eval 10.0:
# uv run packages/evals/src/ranking/fixtures/pytrec-eval/generate.py
#
# trec_eval 10.0 compares the scores of a ranked list as doubles (commit
# dc0c991c, "Convert float to double"); 9.0.8, which the released wheels of
# pytrec_eval build, compares them as C floats. ./ranking follows 10.0 (ranking
# ADR 0002). trec_eval prints each value with 4 decimals, so the script reads
# the values through pytrec_eval, whose setup.py builds the trec_eval sources
# in a local trec_eval folder when one is there: it downloads both release
# tarballs, checks their sha256, puts trec_eval 10.0 in that folder, and
# builds pytrec_eval into a temporary folder.
#
# The inputs are cases.json: the 44 cases of @zukhruf/mteb's
# src/evaluators/fixtures/retrieval-metrics.json (random qrels and runs:
# graded, negative and unjudged relevance, ties, scores that collide as
# float32, unsorted cutoffs), copied into this package on 2026-11-30.
# expected.json holds, for each case:
# - qrels and run: the pairs of the case, in their order.
# - k: the cutoffs of the case, in their order.
# - queries: each query that pytrec_eval evaluates (in the run and in the
#   qrels), in the order of the run, with ndcg_cut, recall, P and map_cut at
#   each cutoff, map and recip_rank, then success at each cutoff, then unj
#   at each cutoff, bpref and infAP, as RelevanceEvaluator.evaluate gives
#   them; then the measures of the first group again under "<name> (-J)",
#   from an evaluator with judged_docs_only_flag, trec_eval's -J, which
#   removes the documents that the qrels do not hold or grade below 0 before
#   any measure. Then, from evaluators with relevance_level=2, trec_eval's
#   -l 2, which reads a grade of 2 or more as relevant: the measures of the
#   first group, bpref and infAP under "<name> (-l 2)", and the measures of
#   the first group with judged_docs_only_flag under "<name> (-l 2 -J)".
#   ndcg_cut is among them, as trec_eval's nDCG reads the grade and not the
#   level. pytrec_eval imports numpy, so the header pins it.
# - means: the mean of each measure over those queries as MTEB and BEIR
#   take it, sum(values) / len(values) with CPython's sum.
# Never edit expected.json by hand: run this script again.
import hashlib
import importlib.metadata
import json
import platform
import shutil
import subprocess
import sys
import tarfile
import tempfile
import urllib.request
from pathlib import Path

assert platform.python_version() == "3.12.9", platform.python_version()

TREC_EVAL = (
    "https://github.com/usnistgov/trec_eval/archive/refs/tags/v10.0.tar.gz",
    "3edc204c0b9b8d8fddd02c797688213dc77180ee696d14a4a66cfb32e82c1051",
    "trec_eval-10.0",
)
PYTREC_EVAL = (
    "https://files.pythonhosted.org/packages/2b/ea/83ddbb17763272db4322f6d2287cc0183bbf91b9dece6c321758c41136cc/pytrec_eval_terrier-0.5.11.tar.gz",
    "37258242d8bc1f8ed47a819c5b176198b1b4871f3c3a5f34349e534f74811924",
    "pytrec_eval_terrier-0.5.11",
)

HERE = Path(__file__).resolve().parent
work = Path(tempfile.mkdtemp(prefix="pytrec-eval-"))


def unpack(release: tuple[str, str, str]) -> Path:
    url, sha256, folder = release
    with urllib.request.urlopen(url) as response:
        data = response.read()
    assert hashlib.sha256(data).hexdigest() == sha256, (url, hashlib.sha256(data).hexdigest())
    archive = work / Path(url).name
    archive.write_bytes(data)
    with tarfile.open(archive) as tar:
        tar.extractall(work, filter="data")
    return work / folder


try:
    trec_eval = unpack(TREC_EVAL)
    pytrec_eval_source = unpack(PYTREC_EVAL)
    shutil.copytree(trec_eval, pytrec_eval_source / "trec_eval")
    site = work / "site"
    subprocess.run(
        [sys.executable, "-m", "pip", "install", "--quiet", "--no-build-isolation", "--no-deps",
         "--target", str(site), str(pytrec_eval_source)],
        check=True,
    )
    sys.path.insert(0, str(site))
    import pytrec_eval

    # Two scores that are equal as C floats and not as doubles: trec_eval 9.0.8
    # ties them and ranks the greater id first (recip_rank 0.5), 10.0 ranks
    # the higher double first (1.0).
    probe = pytrec_eval.RelevanceEvaluator({"q": {"a": 1}}, {"recip_rank"})
    assert probe.evaluate({"q": {"a": 0.812345678912, "b": 0.812345678905}})["q"]["recip_rank"] == 1.0

    cases = []
    for golden in json.loads((HERE / "cases.json").read_text(encoding="utf-8"))["cases"]:
        qrels = {query: dict(documents) for query, documents in golden["qrels"]}
        run = {query: dict(documents) for query, documents in golden["run"]}
        cutoffs = ",".join(str(k) for k in golden["k"])
        evaluator = pytrec_eval.RelevanceEvaluator(
            qrels,
            {f"ndcg_cut.{cutoffs}", f"recall.{cutoffs}", f"P.{cutoffs}", f"map_cut.{cutoffs}", "map", "recip_rank",
             f"success.{cutoffs}"},
        )
        evaluation = evaluator.evaluate(run)
        names = [f"{measure}_{k}" for measure in ("ndcg_cut", "recall", "P", "map_cut") for k in golden["k"]]
        names += ["map", "recip_rank"]
        names += [f"success_{k}" for k in golden["k"]]
        judged_only = pytrec_eval.RelevanceEvaluator(
            qrels,
            {f"ndcg_cut.{cutoffs}", f"recall.{cutoffs}", f"P.{cutoffs}", f"map_cut.{cutoffs}", "map", "recip_rank",
             f"success.{cutoffs}"},
            judged_docs_only_flag=True,
        ).evaluate(run)
        incomplete = pytrec_eval.RelevanceEvaluator(qrels, {f"unj.{cutoffs}", "bpref", "infAP"}).evaluate(run)
        incomplete_names = [f"unj_{k}" for k in golden["k"]] + ["bpref", "infAP"]
        level_2 = pytrec_eval.RelevanceEvaluator(
            qrels,
            {f"ndcg_cut.{cutoffs}", f"recall.{cutoffs}", f"P.{cutoffs}", f"map_cut.{cutoffs}", "map", "recip_rank",
             f"success.{cutoffs}", "bpref", "infAP"},
            relevance_level=2,
        ).evaluate(run)
        level_2_names = names + ["bpref", "infAP"]
        level_2_judged_only = pytrec_eval.RelevanceEvaluator(
            qrels,
            {f"ndcg_cut.{cutoffs}", f"recall.{cutoffs}", f"P.{cutoffs}", f"map_cut.{cutoffs}", "map", "recip_rank",
             f"success.{cutoffs}"},
            relevance_level=2,
            judged_docs_only_flag=True,
        ).evaluate(run)
        assert (judged_only.keys() == evaluation.keys() == incomplete.keys() == level_2.keys()
                == level_2_judged_only.keys())
        queries = [[query, {**{name: evaluation[query][name] for name in names},
                            **{name: incomplete[query][name] for name in incomplete_names},
                            **{f"{name} (-J)": judged_only[query][name] for name in names},
                            **{f"{name} (-l 2)": level_2[query][name] for name in level_2_names},
                            **{f"{name} (-l 2 -J)": level_2_judged_only[query][name] for name in names}}]
                   for query in run if query in evaluation]
        names += (incomplete_names + [f"{name} (-J)" for name in names]
                  + [f"{name} (-l 2)" for name in level_2_names] + [f"{name} (-l 2 -J)" for name in names])
        values = {name: [measures[name] for _, measures in queries] for name in names}
        cases.append({"qrels": golden["qrels"], "run": golden["run"], "k": golden["k"], "queries": queries,
                      "means": {name: sum(values[name]) / len(values[name]) for name in names}})
finally:
    shutil.rmtree(work)

generator = (f"generate.py: pytrec_eval 0.5.11 built against trec_eval 10.0, "
             f"CPython {platform.python_version()}, inputs of cases.json")
(HERE / "expected.json").write_text(
    json.dumps({"generator": generator, "cases": cases}, ensure_ascii=False) + "\n",
    encoding="utf-8",
)
print(f"{generator}: {len(cases)} cases, {sum(len(case['queries']) for case in cases)} queries", file=sys.stderr)
