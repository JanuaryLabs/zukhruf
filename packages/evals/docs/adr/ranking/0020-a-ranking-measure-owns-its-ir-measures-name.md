# A ranking measure owns its ir_measures name

Superseded in part on 2026-12-17 (#8963) for the option "A parser". Its first consumer came, agent-plugin's `score.mjs --measure`, and `parseMeasure(name)` reads an ir_measures name, an alias too, back to the measure of `./ranking`, which prints the canonical name ([ranking ADR 0025](./0025-a-measure-is-also-parsed-from-its-ir-measures-name.md)).

Status: Accepted 2026-12-15 (backlog #8366, step 1 of the approved plan). It changes [ranking ADR 0016](./0016-a-relevance-evaluator-scores-runs-on-a-test-collection-and-a-depth-pool-pools-them-as-the-leaders-of-ranked-lists-do.md) and [ranking ADR 0017](./0017-runs-compare-from-their-per-query-scores-and-the-verdicts-are-a-json-format-as-ranx-compare-and-report-save-do.md) in part: `RelevanceEvaluator` takes a list of measures, and `compareRuns` and `decideRuns` a list of scores, where they took a map of names. [Report ADR 0007](../report/0007-cutoffs-draws-a-score-at-each-cut-off-and-test-scores-draws-each-tests-score-in-two-runs.md), rule 1: `Cutoffs` reads `${score}@${k}`.

Decision-makers: Ezz, on 2026-12-14, chose ir_measures' names for the measures, and on 2026-12-15 the list of named measures in place of the `{ name: scorer }` map (#8366). The zukhruf session of #8366, on the shape, from the sources below.

Every host named each scorer by hand in a `{ name: scorer }` map, so one measure had many names and one name could hide another measure: `'nDCG@10'` on a `k: 5` scorer compiled, capricious's SciFact wrote `MRR`, agent-backlog `MRR@10` and `S@5`, meddit `useful-recall@10` for what is `R(rel=2)@10`. The name is also in the seed of each verdict's bootstrap (`paired-runs.ts`), so a name that drifts moves the verdicts.

| Leader            | Who names a measure                                                                         | Canonical form                                                                        | Source                                                       |
| ----------------- | ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| ir_measures 0.4.3 | The measure object: `str(nDCG@10)` is `nDCG@10`; `parse_measure` reads the same names back  | Yes: aliases print the canonical name (`MRR@10` prints `RR@10`), defaults are dropped | `measures/base.py:85-108`, `util.py:328-361`                 |
| PyTerrier 1.1.2   | ir_measures' objects, the column named `str(measure)`; a string is kept as typed            | Through ir_measures                                                                   | `_evaluation/_rendering.py:74-96`, `_execution.py:30`        |
| ranx 0.3.21       | The caller's string, `ndcg@10`, `hit_rate@5-l2`; the result is keyed by the string as typed | No                                                                                    | `ranx/meta/evaluate.py:19-40,146`                            |
| pytrec_eval       | The caller's trec_eval names, `ndcg_cut_10`, `recip_rank`                                   | No                                                                                    | ir_measures `util.py:365-400`                                |
| BEIR, MTEB        | Built from k: `NDCG@{k}`, `MRR@{k}`; MTEB renames them `ndcg_at_{k}`                        | No                                                                                    | `beir/retrieval/evaluation.py:92-95`, `retrieval_metrics.py` |

Only ir_measures makes the name a property of the measure, one canonical string for one computation. That is what #8366 wants.

## Decision

1. `./ranking` exports `interface Measure<N extends string = string> extends Scorer<Ranking> { readonly name: N }`. It has `higherIsBetter`, so it is also the core's `Score`.
2. Each measure of `./ranking` prints the name that ir_measures 0.4.3 prints for the same measure (`Measure.__repr__`), from its options: the measure's own name, never an alias; each param that differs from its default, in parentheses, as Python's `repr` prints it (`judged_only=True`); then `@` and the cutoff when the measure has one. A param given at its default is not printed. ir_measures prints the params in the order they were given, so `P(rel=2,judged_only=True)@10` and `P(judged_only=True,rel=2)@10` are two names of one measure there; the package prints them in the order of the measure's `SUPPORTED_PARAMS`, `rel` before `judged_only`, so one measure has one name.

   | Class                      | Names                                                                 |
   | -------------------------- | --------------------------------------------------------------------- |
   | `NormalizedDcg`            | `nDCG@10`, `nDCG(judged_only=True)@10`                                |
   | `HitRate`                  | `Success@5`, `Success(rel=2)@5`, `Success(rel=2,judged_only=True)@10` |
   | `ReciprocalRank`           | `RR`, `RR@10`, `RR(rel=2)@10`                                         |
   | `AveragePrecision`         | `AP`, `AP@100`, `AP(rel=2)@100`                                       |
   | `BinaryPreference`         | `Bpref`, `Bpref(rel=2)`                                               |
   | `InferredAveragePrecision` | `infAP`, `infAP(rel=2)`                                               |
   | `RankedPrecision`          | `P@10`, `P(rel=2)@10`                                                 |
   | `RankedRecall`             | `R@100`, `R(rel=2)@10`                                                |
   | `Unjudged`                 | `Unjudged@10`                                                         |

3. The type of `name` is the same string, and the name, its type and the score come from the same fields. Each class is generic over its options object, `HitRate<const O extends HitRateOptions>`, and `MeasureName<Base, O, Reads>` prints the name type from the options that the class reads (`Reads`: nDCG reads `k` and `judgedOnly`; bpref and infAP `relevanceLevel` only; Unjudged `k`), a left-out or optional option meaning its default; the runtime printer, `irMeasuresName(base, options, reads)`, prints from the same reads and no other field. So `new HitRate({ k: 5, relevanceLevel: 2 }).name` is typed `'Success(rel=2)@5'`, and a host that names a measure by a string in a comparison design or a decision rule gets a compile error for a name that no measure of its list prints. A `k` typed `number` gives `` `Success@${number}` ``; a level or a flag typed wide, or an optional literal, gives the union of its names. An option that a class does not read does not compile (`OnlyOptions`), from a literal or from a variable that a host shares between measures, as the measures' tests already refused `new NormalizedDcg({ k: 10, relevanceLevel: 2 })` (ranking ADR 0005): `const o = { k: 10, relevanceLevel: 2 } as const` fits `HitRate` and `RankedRecall`, and not `NormalizedDcg`.
4. `RankedPrecision` and `RankedRecall` are the core's `Precision` and `Recall` over `RankedMatches`, with the name that only that pair has. `Precision` and `Recall` stay generic over their input and unnamed: a `Matches` of classes or leaves has no ir_measures name.
5. `Unjudged@k` is a name of its own in ir_measures' grammar. ir_measures' `Judged@k` is not its complement: it divides by the length of a shorter list and counts a negative grade as judged (`providers/judged_provider.py:47-57`), where trec_eval's `unj` divides by k and counts it as unjudged.
6. `new RelevanceEvaluator(collection, measures: readonly Measure[])` scores each measure under its own name. `compareRuns(declared, scores, measures: readonly Score[], coverage)`, `decideRuns(declared, scores, measures: readonly Score[])` and `new RiskAwareDecision({ rule, measures: readonly Score[], comparison })` read each measure's direction from the score of its name; a list of `Measure`s is such a list. Designs and rules keep naming measures by string. A list that names one measure twice is a `RangeError` that names it, where a map could not repeat a key.
7. A golden test checks every name against ir_measures 0.4.3: `src/ranking/fixtures/ir-measures/generate.py` gives each class's ir_measures measure the params of its options, an option given at its default too, in `SUPPORTED_PARAMS` order, records `str(measure)` and checks that `parse_measure` reads it back to itself. A type test of each class holds its type to the same text.

## Considered Options

- **A parser, `measure('nDCG@10')`, with the literal type free from a `const` parameter.** No consumer declares a measure as a string: every `measures` block of capricious, agent-backlog and meddit constructs classes (searched 2026-12-14). Options would become a string mini-language with no completion of params. Wait for its first consumer, such as a `--measure nDCG@10` flag.
- **A registry of names, so a host's measure cannot claim a built-in name.** It fails the zero-consumer test: no host has a measure that claims one, and a global map would have to be filled before a declaration loads. ir_measures' own custom measures do not register either (`define_byquery` measures print but do not parse). The risk stays named: a host class that prints `Success@5` is read as the standard measure.
- **The host names, the package checks: `named('nDCG@10', scorer)`, or the map with a check that the key is `scorer.name`.** The name is written twice.
- **ir_measures' print order, the order given.** It makes two names of one measure (probed: `P(rel=2,judged_only=True)@10 != P(judged_only=True,rel=2)@10`).
- **`Judged@k` for `Unjudged`.** Its rules differ (rule 5).
- **The measure owns its ir_measures name.** This option is chosen.

## Consequences

- A host lists measures and never names them; capricious, agent-backlog and meddit move from their maps to lists, and `MRR`, `S@k` and `unjudged@k` become `RR`, `Success@k` and `Unjudged@k`.
- The name seeds each verdict's bootstrap (ranking ADR 0017), so a host whose names change draws new resamples: its intervals and p move slightly.
- A type argument written by hand is the caller's claim, as in `new Map<string, number>()`: `new ReciprocalRank<{ k: 10 }>()` types `'RR@10'` and prints `RR`, since the options of ReciprocalRank are optional. A constructor that refuses it (a rest parameter conditional on `O`) loses the `const` inference of every call in TypeScript 7.0.2 (probed 2026-12-15), so the package keeps the optional parameter; `new ReciprocalRank<10>()` and `new AveragePrecision<undefined, 3>()` do not compile.
- The type-level printer mirrors the runtime printer and can drift from it; the type test of each class catches a drift (a mutation of the printer's order, of `True` and of one class's type each failed the type check, 2026-12-15).
- A host's own measure names itself in the same grammar, an identifier and no white space, so trec_eval `-q` lines and ir_measures could still read it.
