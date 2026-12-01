# /// script
# requires-python = "==3.12.9"
# dependencies = [
#   "mteb==2.26.28",
#   "numpy==2.5.5",
#   "pytrec-eval-terrier==0.5.11",
#   "scikit-learn==1.9.1",
#   "torch==2.15.0",
# ]
# [tool.uv]
# exclude-newer = "2026-12-01T00:00:00Z"
# ///
# Makes the fixture of the MTEB golden test of ./ranking with MTEB 2.26.28:
# uv run packages/evals/src/ranking/fixtures/mteb/generate.py
#
# MTEB 2.26.28 scores a retrieval task in AbsTaskRetrieval._evaluate_subset:
# _filter_queries_without_positives drops each query whose qrels are empty,
# the search model answers the queries that are left (a reranking task gives
# it top_ranked, the candidates of each query), RetrievalEvaluator.evaluate
# drops the best document of each query when the task sets skip_first_result
# and calls calculate_retrieval_scores, and make_score_dict names the scores.
# calculate_retrieval_scores takes ndcg_cut, map_cut, recall, P and success
# from pytrec_eval (the released wheel 0.5.11, built on trec_eval 9.0.8),
# takes MRR@k from its own mrr, and the nAUC of each from evaluate_abstention.
# This script runs those functions of MTEB on the cases below, which
# cases.json holds as it wrote them, and writes for each case to
# expected.json:
# - qrels and k: the qrels of the queries MTEB kept, and the cutoffs.
# - run: the run that MTEB handed pytrec_eval, after skip_first_result and
#   top_ranked, as RelevanceEvaluator.evaluate received it.
# - queries: each query pytrec_eval evaluated, in its order, with its
#   measures (all_scores of RetrievalEvaluationResult).
# - means: the mean of each pytrec_eval measure over those queries as
#   parse_metrics_from_scores computed it, before it rounds it to 5 decimals.
# - scores: MTEB's score dict (make_score_dict), in its order. A float that
#   JSON cannot hold is a string.
# expected.json also holds, for each pair of lists of nauc-cases.json (80
# random confidences and metrics with ties, copied from @zukhruf/mteb's
# src/evaluators/fixtures/retrieval-metrics.json on 2026-12-01), MTEB's nauc
# of the two and its confidence_scores of the metrics.
# Never edit cases.json or expected.json by hand: run this script again.
import importlib.metadata
import json
import math
import platform
import sys
from pathlib import Path

import numpy as np
import pytrec_eval
import torch
from datasets import Dataset

import mteb
import mteb._evaluators.retrieval_metrics as retrieval_metrics
from mteb._evaluators.retrieval_evaluator import RetrievalEvaluator
from mteb._evaluators.retrieval_metrics import confidence_scores, make_score_dict, nauc
from mteb.abstasks.retrieval import AbsTaskRetrieval, _filter_queries_without_positives
from mteb.models.search_wrappers import SearchEncoderWrapper

assert platform.python_version() == "3.12.9", platform.python_version()
VERSIONS = {name: importlib.metadata.version(name)
            for name in ("mteb", "numpy", "pytrec-eval-terrier", "scikit-learn", "torch")}
assert VERSIONS == {"mteb": "2.26.28", "numpy": "2.5.5", "pytrec-eval-terrier": "0.5.11",
                    "scikit-learn": "1.9.1", "torch": "2.15.0"}, VERSIONS

HERE = Path(__file__).resolve().parent
MTEB_K = list(AbsTaskRetrieval.k_values)
assert MTEB_K == [1, 3, 5, 10, 20, 100, 1000], MTEB_K


# The run each RelevanceEvaluator.evaluate of calculate_retrieval_scores
# receives, and each value parse_metrics_from_scores rounds to 5 decimals, in
# their order: the module reads pytrec_eval and round as its globals (nauc
# rounds too, with no digits).
evaluated_runs: list[dict[str, dict[str, float]]] = []
unrounded: list[float] = []


class RecordingEvaluator:
    def __init__(self, qrels, measures):
        self.evaluator = pytrec_eval.RelevanceEvaluator(qrels, measures)

    def evaluate(self, run):
        evaluated_runs.append({query: dict(documents) for query, documents in run.items()})
        return self.evaluator.evaluate(run)


class RecordingPytrecEval:
    RelevanceEvaluator = RecordingEvaluator


def recording_round(value, digits=None):
    if digits is None:
        return round(value)
    unrounded.append(value)
    return round(value, digits)


retrieval_metrics.pytrec_eval = RecordingPytrecEval
retrieval_metrics.round = recording_round


# An encoder whose similarity of a query and a document is the score the
# case gives them: a query is a one-hot vector, a document holds its score for
# each query, as float64. SearchEncoderWrapper keeps its mteb_model_meta and
# reads none of it.
class ScoreEncoder:
    mteb_model_meta = None

    def __init__(self, query_ids: list[str], scores: dict[str, dict[str, float]]):
        self.query_ids = query_ids
        self.scores = scores

    def encode(self, inputs, *, prompt_type=None, **kwargs):
        texts = [text for batch in inputs for text in batch["text"]]
        if prompt_type is not None and prompt_type.value == "query":
            return np.array([[1.0 if query == text else 0.0 for query in self.query_ids] for text in texts])
        return np.array([[self.scores[query].get(text, 0.0) for query in self.query_ids] for text in texts])

    def similarity(self, left, right):
        return torch.as_tensor(left) @ torch.as_tensor(right).T


def search_top_ranked(case: dict, queries: Dataset) -> dict[str, dict[str, float]]:
    task_metadata = mteb.get_task("SciFact").metadata
    documents = sorted({document for scores in case["scores"].values() for document in scores})
    corpus = Dataset.from_dict({"id": documents, "text": documents, "title": [""] * len(documents)})
    model = SearchEncoderWrapper(ScoreEncoder(list(queries["id"]), case["scores"]))
    encode_kwargs = {"batch_size": 32, "show_progress_bar": False}
    model.index(corpus, task_metadata=task_metadata, hf_split="test", hf_subset="default",
                encode_kwargs=encode_kwargs)
    return model.search(queries, task_metadata=task_metadata, hf_split="test", hf_subset="default",
                        top_k=max(case["k"]), encode_kwargs=encode_kwargs, top_ranked=case["top_ranked"])


def jsonable(value):
    if isinstance(value, float) and not math.isfinite(value):
        return repr(value)
    return value


def pairs(mapping: dict) -> list:
    return [[key, pairs(value) if isinstance(value, dict) else jsonable(value)] for key, value in mapping.items()]


# Two scores that are equal as C floats and not as doubles: pytrec_eval
# 0.5.11 (trec_eval 9.0.8) ties them and ranks the greater id first.
COLLISION = {"a": 0.812345678912, "b": 0.812345678905}
assert np.float32(COLLISION["a"]) == np.float32(COLLISION["b"])

CASES = [
    {"name": "an exact tie ranks the greater id first",
     "qrels": {"q1": {"a": 1}, "q2": {"c": 2, "a": 1}},
     "run": {"q1": {"a": 0.5, "b": 0.5, "c": 0.25}, "q2": {"a": 0.75, "c": 0.75, "b": 0.75}},
     "k": [1, 2, 3]},
    {"name": "two scores that are one float32 and two doubles",
     "qrels": {"q1": {"a": 1}},
     "run": {"q1": dict(COLLISION)},
     "k": [1, 2]},
    {"name": "the scores of the float32 collision apart",
     "qrels": {"q1": {"a": 1}},
     "run": {"q1": {"a": 0.9, "b": 0.8}},
     "k": [1, 2]},
    {"name": "skip_first_result drops the first document of a tie at the top in the order of the run",
     "qrels": {"q1": {"c": 1, "a": 1}},
     "run": {"q1": {"b": 0.9, "c": 0.9, "a": 0.5, "d": 0.4}},
     "k": [1, 3],
     "skip_first_result": True},
    {"name": "skip_first_result drops the best document",
     "qrels": {"q1": {"a": 2, "d": 1}, "q2": {"x": 1}},
     "run": {"q1": {"a": 0.25, "b": 0.875, "d": 0.5}, "q2": {"x": 0.75, "y": 0.5}},
     "k": [1, 3],
     "skip_first_result": True},
    {"name": "MTEB's cutoffs over a long run with graded and negative grades",
     "qrels": {"q1": {"d02": 3, "d07": 1, "d15": 2, "d25": 1, "d99": 3, "d03": 0, "d04": -1},
               "q2": {"d01": 1},
               "q3": {"d05": -2, "d06": 2}},
     "run": {"q1": {f"d{index:02}": 1 - index / 64 for index in range(1, 31)},
             "q2": {f"d{index:02}": index / 32 for index in range(1, 25)},
             "q3": {f"d{index:02}": (index % 7) / 8 for index in range(1, 12)}},
     "k": MTEB_K},
    {"name": "a query whose qrels judge no document relevant scores 0 and counts in the mean",
     "qrels": {"q1": {"a": 1}, "q2": {"x": 0, "y": -1}},
     "run": {"q1": {"b": 0.5, "a": 0.25}, "q2": {"x": 0.5, "y": 0.25}},
     "k": [1, 2, 10]},
    {"name": "a query with empty qrels leaves the evaluation before the search",
     "qrels": {"q1": {"a": 1}, "q2": {}},
     "run": {"q1": {"a": 0.25, "b": 0.5}, "q2": {"a": 0.5}},
     "k": [1, 2]},
    {"name": "top_ranked: the reranker scores the candidates of each query and keeps the top k",
     "qrels": {"q1": {"a": 1, "e": 2}, "q2": {"b": 1}, "q3": {"c": 1}},
     "scores": {"q1": {"a": 0.875, "b": 0.75, "c": 0.5, "d": 0.625, "e": 0.25},
                "q2": {"a": 0.5, "b": 0.25, "c": 0.125},
                "q3": {"a": 0.5, "c": 0.75}},
     "top_ranked": {"q1": ["b", "c", "d", "e"], "q2": ["c", "b"], "q3": []},
     "k": [1, 3]},
    {"name": "the mean over many queries in the order of the run",
     "qrels": {f"q{query}": {f"d{(query * 7 + document) % 13}": (query + document) % 4
                             for document in range(5)} for query in range(9)},
     "run": {f"q{query}": {f"d{(query * 5 + document) % 13}": float(np.float32(math.sin(query * 13 + document)))
                           for document in range(8)} for query in range(9)},
     "k": [1, 3, 5, 10]},
]

expected = []
for case in CASES:
    queries = Dataset.from_dict({"id": list(case["qrels"]), "text": list(case["qrels"])})
    qrels, queries = _filter_queries_without_positives(case["qrels"], queries)
    if "top_ranked" in case:
        run = search_top_ranked(case, queries)
    else:
        run = {query: dict(case["run"][query]) for query in queries["id"]}
    evaluated_runs.clear()
    unrounded.clear()
    evaluator = RetrievalEvaluator(corpus=None, queries=queries, task_metadata=None, hf_split="test",
                                   hf_subset="default", top_k=max(case["k"]), timer=None)
    result = evaluator.evaluate(qrels, run, case["k"], skip_first_result=case.get("skip_first_result", False))
    scores = make_score_dict(ndcg=result.ndcg, _map=result.map, recall=result.recall,
                             precision=result.precision, mrr=result.mrr, naucs=result.naucs,
                             naucs_mrr=result.naucs_mrr, hit_rate=result.hit_rate, task_scores={})
    # parse_metrics_from_scores rounds, for each k in order, NDCG, MAP,
    # Recall, P and HitRate.
    names = [f"{measure}_{k}" for k in case["k"] for measure in ("ndcg_cut", "map_cut", "recall", "P", "success")]
    keys = [f"{name}_at_{k}" for k in case["k"] for name in ("ndcg", "map", "recall", "precision", "hit_rate")]
    assert len(unrounded) == len(names), (case["name"], len(unrounded))
    means = dict(zip(names, unrounded, strict=True))
    for name, key in zip(names, keys, strict=True):
        assert round(means[name], 5) == scores[key], (case["name"], key)
    assert len(evaluated_runs) == 1, case["name"]
    expected.append({
        "name": case["name"],
        "qrels": pairs(qrels),
        "k": case["k"],
        "run": pairs(evaluated_runs[0]),
        "queries": pairs(result.all_scores),
        "means": pairs(means),
        "scores": pairs(scores),
    })

naucs = []
for golden in json.loads((HERE / "nauc-cases.json").read_text(encoding="utf-8"))["cases"]:
    naucs.append({
        "confidence": golden["confidence"],
        "metrics": golden["metrics"],
        "nauc": jsonable(float(nauc(np.array(golden["confidence"]), np.array(golden["metrics"])))),
        "confidence_scores": pairs(confidence_scores(golden["metrics"])),
    })

generator = (f"generate.py: MTEB {VERSIONS['mteb']}, pytrec_eval-terrier {VERSIONS['pytrec-eval-terrier']}, "
             f"numpy {VERSIONS['numpy']}, scikit-learn {VERSIONS['scikit-learn']}, torch {VERSIONS['torch']}, "
             f"CPython {platform.python_version()}")
(HERE / "cases.json").write_text(
    json.dumps({"generator": generator, "cases": CASES}, ensure_ascii=False) + "\n", encoding="utf-8")
(HERE / "expected.json").write_text(
    json.dumps({"generator": generator, "cases": expected, "nauc": naucs}, ensure_ascii=False) + "\n", encoding="utf-8")
print(f"{generator}: {len(expected)} cases, {sum(len(case['queries']) for case in expected)} queries, "
      f"{len(naucs)} nAUC cases",
      file=sys.stderr)
