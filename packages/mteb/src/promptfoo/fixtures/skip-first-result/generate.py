# /// script
# requires-python = "==3.12.9"
# dependencies = ["mteb==2.26.28", "numpy==2.5.4", "torch==2.14.1", "datasets==5.1.0"]
# ///
# Makes the fixture of the skip_first_result test of promptfoo.test.ts with
# Python MTEB:
# uv run packages/mteb/src/promptfoo/fixtures/skip-first-result/generate.py
#
# It writes the folder dataset (README.md, corpus.jsonl, queries.jsonl,
# qrels/test.jsonl) next to this file, and expected.json: the search of the
# task, and the measures of each query in MTEB's evaluation of the task with
# skip_first_result = True: pytrec_eval's ndcg, map, recall, P and success of
# calculate_retrieval_scores(..., skip_first_result=True) and MTEB's MRR of
# the run that it drops the first result from, by MTEB's score keys; and the
# run that MTEB scores after it drops the first result of each query: its
# documents and their scores in the order of MTEB's dict.
# Never edit expected.json by hand: run this script again.
#
# The text of each document and query is its vector: "9 2" is [9, 2]. The
# model scores with the dot product, so q1 ("1 0") scores each document by its
# first number and q2 ("0 1") by its second. SearchEncoderWrapper searches
# the corpus in chunks of one document, so torch.topk never orders equal
# scores and the order of the search is the order of MTEB's heap.
#
# d1 and d3 tie at the top of q1: MTEB drops the one that its search lists
# first, as Python's sorted is stable, and only d3 is relevant, so dropping
# the other one changes the scores. The best document of q2 has no tie, and
# it is relevant.
import importlib.metadata
import json
import os
import platform
import sys
import tempfile
from pathlib import Path

VERSIONS = {"mteb": "2.26.28", "numpy": "2.5.4", "torch": "2.14.1", "datasets": "5.1.0"}
for name, version in VERSIONS.items():
    assert importlib.metadata.version(name) == version, (name, importlib.metadata.version(name))
assert platform.python_version() == "3.12.9", platform.python_version()

HERE = Path(__file__).resolve().parent
CORPUS_CHUNK_SIZE = 1

CORPUS = [
    ("d1", "9 2"),
    ("d2", "4 7"),
    ("d3", "9 5"),
    ("d4", "3 9"),
    ("d5", "6 1"),
    ("d6", "2 4"),
    ("d7", "5 3"),
]

# (id, text, relevant documents)
QUERIES = [
    ("q1", "1 0", ["d3", "d7"]),
    ("q2", "0 1", ["d4", "d6"]),
]


def write_jsonl(path: Path, rows: list[dict]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("".join(json.dumps(row) + "\n" for row in rows), encoding="utf-8")


(HERE / "README.md").write_text(
    """---
configs:
  - config_name: default
    data_files:
      - split: test
        path: qrels/test.jsonl
  - config_name: corpus
    data_files:
      - split: corpus
        path: corpus.jsonl
  - config_name: queries
    data_files:
      - split: queries
        path: queries.jsonl
---
""",
    encoding="utf-8",
)
write_jsonl(HERE / "corpus.jsonl", [{"_id": doc, "text": text} for doc, text in CORPUS])
write_jsonl(HERE / "queries.jsonl", [{"_id": query, "text": text} for query, text, _ in QUERIES])
write_jsonl(
    HERE / "qrels" / "test.jsonl",
    [{"query-id": query, "corpus-id": doc, "score": 1} for query, _, docs in QUERIES for doc in docs],
)

# The datasets library keeps the Arrow files of a local dataset in its cache.
# A temporary cache leaves nothing behind.
with tempfile.TemporaryDirectory() as cache:
    os.environ["HF_DATASETS_CACHE"] = cache
    os.environ["HF_HUB_OFFLINE"] = "1"

    import mteb._evaluators.retrieval_metrics as retrieval_metrics
    import numpy as np
    from mteb.abstasks.retrieval import AbsTaskRetrieval
    from mteb.abstasks.task_metadata import TaskMetadata
    from mteb.models.abs_encoder import AbsEncoder
    from mteb.models.model_meta import ModelMeta, ScoringFunction
    from mteb.models.search_wrappers import SearchEncoderWrapper

    class Coordinates(AbsEncoder):
        mteb_model_meta = ModelMeta.create_empty(
            overwrites={"name": "test/coordinates", "revision": "1", "similarity_fn_name": ScoringFunction.DOT_PRODUCT}
        )

        def __init__(self) -> None:
            pass

        def encode(self, inputs, *, task_metadata, hf_split, hf_subset, prompt_type=None, **kwargs):
            return np.array(
                [[float(value) for value in text.split()] for batch in inputs for text in batch["text"]],
                dtype=np.float32,
            )

    class SkipFirstResultFixture(AbsTaskRetrieval):
        metadata = TaskMetadata(
            name="SkipFirstResultFixture",
            description="The skip_first_result fixture of @zukhruf/mteb.",
            dataset={"path": str(HERE), "revision": "1"},
            type="Retrieval",
            category="t2t",
            modalities=["text"],
            eval_splits=["test"],
            eval_langs=["eng-Latn"],
            main_score="ndcg_at_10",
        )
        skip_first_result = True

    task = SkipFirstResultFixture()
    task.load_data()
    split = task.dataset["default"]["test"]
    location = {
        "task_metadata": task.metadata,
        "hf_split": "test",
        "hf_subset": "default",
        "encode_kwargs": {},
    }

    # The search of MTEB's evaluation: all queries with the task's top_k.
    model = SearchEncoderWrapper(Coordinates(), corpus_chunk_size=CORPUS_CHUNK_SIZE)
    model.index(split["corpus"], **location)
    run = model.search(split["queries"], top_k=task._top_k, top_ranked=None, **location)
    q1 = sorted(run["q1"].items(), key=lambda item: item[1], reverse=True)
    assert q1[0][1] == q1[1][1] and {q1[0][0], q1[1][0]} == {"d1", "d3"}, q1
    q2 = sorted(run["q2"].values(), reverse=True)
    assert q2[0] > q2[1], q2

    # calculate_retrieval_scores gives the MRR of each query only to its
    # means, and the run without the first results only to its measures:
    # record that run and what MTEB's mrr returns for it.
    recorded = {}
    original_mrr = retrieval_metrics.mrr

    def recording_mrr(qrels, results, k_values):
        scores = original_mrr(qrels, results, k_values)
        recorded["queries"] = list(results)
        recorded["scored"] = [[query, [[doc, score] for doc, score in docs.items()]] for query, docs in results.items()]
        recorded["mrr"] = scores
        return scores

    retrieval_metrics.mrr = recording_mrr
    k_values = task.k_values
    trec = retrieval_metrics.calculate_retrieval_scores(
        run, split["relevant_docs"], k_values, skip_first_result=task.skip_first_result
    ).all_scores
    retrieval_metrics.mrr = original_mrr
    per_query = [
        [
            query,
            {
                **{
                    f"{name}_at_{k}": trec[query][f"{measure}_{k}"]
                    for name, measure in (
                        ("ndcg", "ndcg_cut"),
                        ("map", "map_cut"),
                        ("recall", "recall"),
                        ("precision", "P"),
                        ("hit_rate", "success"),
                    )
                    for k in k_values
                },
                **{f"mrr_at_{k}": recorded["mrr"][f"MRR@{k}"][index] for k in k_values},
            },
        ]
        for index, query in enumerate(recorded["queries"])
    ]

generator = (
    f"generate.py: mteb {VERSIONS['mteb']}, numpy {VERSIONS['numpy']}, torch {VERSIONS['torch']}, "
    f"datasets {VERSIONS['datasets']}, CPython {platform.python_version()}"
)
(HERE / "expected.json").write_text(
    json.dumps(
        {
            "generator": generator,
            "corpus_chunk_size": CORPUS_CHUNK_SIZE,
            "run": [[query, [[doc, score] for doc, score in docs.items()]] for query, docs in run.items()],
            "per_query": per_query,
            "scored": recorded["scored"],
        },
        indent=1,
    )
    + "\n",
    encoding="utf-8",
)
first = next(doc for doc, score in run["q1"].items() if score == q1[0][1])
print(f"{generator}: {len(per_query)} queries, q1 lists {first} first of its tie", file=sys.stderr)
