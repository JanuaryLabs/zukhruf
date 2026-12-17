# /// script
# requires-python = ">=3.12"
# dependencies = ["ir-measures==0.4.3"]
# ///
# Makes the fixture of measure-names.golden.test.ts with ir_measures 0.4.3,
# whose names the measures of ./ranking print (ranking ADR 0020):
# uv run packages/evals/src/ranking/fixtures/ir-measures/generate.py
#
# Each case is a measure of ./ranking and its options. The script gives the
# ir_measures measure of its class the params of those options (k as cutoff,
# relevanceLevel as rel, judgedOnly as judged_only) in the order of the
# measure's SUPPORTED_PARAMS, an option that the case gives at its default
# value too, checks them (Measure.validate_params), and records str(measure),
# ir_measures' Measure.__repr__: the canonical name, never an alias, the params
# that differ from their defaults, a bool as Python's repr prints it, then @
# and the cut-off. It asserts that parse_measure reads each name back to
# itself. Unjudged has no ir_measures measure (ir_measures' Judged@k differs:
# ranking ADR 0020), so its name is that of a measure that
# ir_measures.define_byquery defines under the name Unjudged; such a measure
# prints, but parse_measure does not know it.
# It also records, for each name of PARSED, what parse_measure reads it as
# (ranking ADR 0025): str() of the measure when parse_measure reads it and its
# validate_params passes, else the name of the error class: an alias, params
# out of order or at their defaults, and names that ir_measures refuses.
# Never edit expected.json by hand: run this script again.
import json
from itertools import product
from pathlib import Path

import ir_measures

assert ir_measures.__version__ == "0.4.3", ir_measures.__version__

HERE = Path(__file__).resolve().parent
MEASURES = {
    "NormalizedDcg": "nDCG",
    "HitRate": "Success",
    "ReciprocalRank": "RR",
    "AveragePrecision": "AP",
    "BinaryPreference": "Bpref",
    "InferredAveragePrecision": "infAP",
    "RankedPrecision": "P",
    "RankedRecall": "R",
}
PARAMS = {"k": "cutoff", "relevanceLevel": "rel", "judgedOnly": "judged_only"}
UNJUDGED = ir_measures.define_byquery(lambda qrels, run: 0.0, name="Unjudged")

# None leaves the option out.
KS = [None, 1, 10]
LEVELS = [None, 1, 2, 3]
FLAGS = [None, False, True]


def options(**grid):
    keys = list(grid)
    for values in product(*grid.values()):
        yield {key: value for key, value in zip(keys, values) if value is not None}


def grid(name):
    if name == "NormalizedDcg":
        return options(k=KS[1:], judgedOnly=FLAGS)
    if name in ("HitRate", "RankedPrecision", "RankedRecall"):
        return options(k=KS[1:], relevanceLevel=LEVELS, judgedOnly=FLAGS)
    if name in ("ReciprocalRank", "AveragePrecision"):
        return options(k=KS, relevanceLevel=LEVELS, judgedOnly=FLAGS)
    return options(relevanceLevel=LEVELS)


def name_of(measure, given):
    params = {PARAMS[option]: value for option, value in given.items()}
    ordered = {key: params[key] for key in measure.SUPPORTED_PARAMS if key in params}
    assert ordered.keys() == params.keys(), (measure, params)
    built = measure(**ordered)
    built.validate_params()
    return str(built)


cases = []
for name, base in MEASURES.items():
    measure = ir_measures.measures.registry[base]
    for given in grid(name):
        printed = name_of(measure, given)
        assert str(ir_measures.parse_measure(printed)) == printed, printed
        cases.append({"measure": name, "options": given, "name": printed})
for k in KS[1:]:
    cases.append({"measure": "Unjudged", "options": {"k": k}, "name": str(UNJUDGED @ k)})

PARSED = [
    # Aliases name the canonical measure.
    "MRR", "MRR@10", "MAP", "MAP@100", "NDCG@10", "Precision@5", "Recall@100", "BPref", "BPref(rel=2)",
    # Params in either order, and at their defaults.
    "P(judged_only=True,rel=2)@10", "RR(rel=1)@10", "nDCG(judged_only=False)@10",
    "Success(judged_only=False,rel=1)@5", "AP(rel=3,judged_only=True)", "infAP(rel=1)",
    # Names that ir_measures refuses.
    "nDCG(rel=2)@10", "infAP@5", "Bpref@10", "Bpref(judged_only=True)", "P(rel=-1)@5", "P@-1",
    "RR(judged_only=1)@3", "P", "Success", "Foo@10", "Unjudged@10", "nDCG@10@5", "P(rel=2@5", "P@010",
    # Names that ir_measures reads and the package refuses.
    "nDCG", "R", "R(rel=0)@5", "P@0", "P@1.5", "P@1_0", "nDCG @ 10", "AP(cutoff=5)@10", "RR(cutoff=10)",
    "nDCG(dcg='exp-log2')@10",
]


def parsed(name):
    try:
        measure = ir_measures.parse_measure(name)
        measure.validate_params()
    except Exception as error:
        return {"input": name, "error": type(error).__name__}
    return {"input": name, "name": str(measure)}


(HERE / "expected.json").write_text(
    json.dumps({"cases": cases, "parsed": [parsed(name) for name in PARSED]}, indent=2) + "\n")
