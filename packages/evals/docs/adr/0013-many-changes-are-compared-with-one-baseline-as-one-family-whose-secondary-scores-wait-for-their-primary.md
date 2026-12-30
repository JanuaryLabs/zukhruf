# Many changes are compared with one baseline as one family, whose secondary scores wait for their primary

Tests changed on 2026-12-30 (#11984): `many-to-one-verdicts.test.ts` no longer holds the types under `@ts-expect-error`. The types themselves stay.

Changed 2026-12-25 (#10138): `Decided` is `TestedResult` and `Ids` is `FamilyChange`, both exported. The text below keeps the names of its date.

Changed 2026-12-15 (#8363): each tested score of both families also carries a simultaneous interval, compatible with the graph that decides it, and `AllPairsVerdicts` runs its Holm family as the Holm graph of `GraphicalBonferroni`, with Holm's decisions ([ADR 0019](./0019-a-verdict-carries-a-simultaneous-interval-compatible-with-its-graph.md)). The procedures of this ADR do not change.

Changed 2026-12-14 (#8245): `ManyToOneVerdicts` and `AllPairsVerdicts` stay the two families of this ADR, unchanged. Each declared design of a run comparison is a Strategy that composes one of them with its `PairedComparison` (`ComparisonDesign` of `./ranking`, [ranking ADR 0017](./ranking/0017-runs-compare-from-their-per-query-scores-and-the-verdicts-are-a-json-format-as-ranx-compare-and-report-save-do.md)), so `compareRuns` asks the design and never reads its kind.

Superseded in part on 2026-12-14 (#8224) for point 9. Each score of each change draws from its own stream, which `PairedComparison` asks for by the ids of the baseline and the change and the name of the score ([ADR 0014](./0014-a-verdicts-p-comes-from-the-paired-permutation-test.md)). So the order of the scores and the changes, and which other scores and changes a family declares, move no verdict; `AllPairsVerdicts` does the same for each pair.

Changed 2026-12-10, #7501 step 0: Run is Experiment. The scorecard class `Run` is `Experiment`, Braintrust's and LangSmith's word for one scored pass over a dataset, so that "run" can mean the TREC run (ranking ADR 0009). `IdentifiedRun` is `IdentifiedExperiment`, whose field is `experiment`, `RunLog#run()` is `RunLog#experiment()`, and `src/scoring/run.ts` is `src/scoring/experiment.ts`. The text below keeps the names of its date.

Superseded in part on 2026-12-10 (#7757) for point 9 and the classes. `ManyToOneVerdicts` and `AllPairsVerdicts` take `comparison: PairedComparison`, where they took `bootstrap: PairedBootstrap`. Each score draws the bootstrap, then the paired permutation test, from one generator, in the order of point 9, and its p is the permutation test's ([ADR 0014](./0014-a-verdicts-p-comes-from-the-paired-permutation-test.md)).

Changed 2026-12-10 (#7867): the citation of ranx and Sakai is corrected; the decision stands. Point 10 says the pairs are "corrected with Holm at 0.05, as ranx and Sakai make one family for each measure", and the leaders table gives ranx "one family for each measure, across all pairs". Neither source uses Holm, and ranx makes that family only when asked:

- ranx (commit 7363db0c) tests with `stat_test = "student"` by default, at `max_p = 0.01` ([`ranx/meta/compare.py:15-17`](https://github.com/AmenRa/ranx/blob/7363db0c35e92e90d6fa6fe73907b760678f765e/ranx/meta/compare.py#L15-L17)). With `"student"` or `"fisher"`, it tests each pair on each measure alone and calls it significant when `p_value <= max_p`, with no correction ([`ranx/statistical_tests/__init__.py:67-86`](https://github.com/AmenRa/ranx/blob/7363db0c35e92e90d6fa6fe73907b760678f765e/ranx/statistical_tests/__init__.py#L67-L86), `paired_student_t_test.py:15`, `fisher_randomization_test.py:46`). Only `stat_test = "tukey"` makes one family for each measure across all systems, through scipy's `tukey_hsd` ([`__init__.py:97-109`](https://github.com/AmenRa/ranx/blob/7363db0c35e92e90d6fa6fe73907b760678f765e/ranx/statistical_tests/__init__.py#L97-L109), `tukey_hsd_test.py:15`): Tukey's studentized range, not Holm. scipy's `tukey_hsd` is one-way: its error term is the pooled variance within each sample, with nobs − k degrees of freedom ([`scipy/stats/_hypotests.py:2118-2143`](https://github.com/scipy/scipy/blob/f04228dcee220b6a6a8389d8d4855d8cb4a9ce59/scipy/stats/_hypotests.py#L2118-L2143)), so it ignores the pairing by test. That proves the line of "What is unproven" that calls it unproven.
- Sakai et al., "Corrected Evaluation Results of the NTCIR WWW-2, WWW-3, and WWW-4 English Subtasks" ([arXiv:2210.10266](https://arxiv.org/abs/2210.10266)), give one table for each measure (nDCG, Q, nERR and iRBU, Tables 10 to 13) headed "Randomised Tukey HSD test results (B = 10,000 trials)", whose runs in the left column "statistically significantly outperform those in the right column at the 5% significance level" (Table 10). One family for each measure across all pairs holds; its procedure is randomised Tukey HSD, not Holm.

What this means for the decision: the sources support the family of point 10 (all pairs, one measure: Sakai, and ranx with `"tukey"`), not its procedure. Holm rests on its own row of the leaders table (any family, assumption-free) and on the rejected option of randomised Tukey HSD. Holm over the k(k-1)/2 pairs controls the FWER at 0.05 under any dependence, so point 10 stands. Unlike randomised Tukey HSD, it does not use the joint distribution of the pairs; the power of the two is not compared here. ranx's default corrects nothing, so it is no precedent for a correction.

Status: accepted (Ezz, 2026-12-10, #7746: procedure B, "Build after the switch"). Built by `ManyToOneVerdicts` and `AllPairsVerdicts` of the core; `PairedVerdicts`, `ComparisonVerdicts`, `PrimaryVerdict` and `CorrectedVerdict` are deleted. It supersedes point 3 of [report ADR 0004](./report/0004-a-summary-interval-bootstraps-the-statistic-of-the-score-and-verdicts-of-many-scores-are-corrected-with-holm.md). The use case and a program with its output are in the recipe [Compare many changes with one baseline](../recipes/compare-many-changes-with-one-control.md).

Decision-makers: Ezz, on the procedure (the graph of Bretz et al. 2009 over the 0.05 / k split, from the simulation of 2026-12-10), on rule (c) for a worse primary score and on the textbook adjusted p of every tested score (2026-12-10, after the review of the first build); the zukhruf session of #7746, on the types and on point 12 below, from the evidence they cite.

## Context

**Use case.** An experiment runs one baseline and k changes on the same tests, and asks for each change: "Is it better than the baseline beyond chance?" Today `PairedVerdicts.verdicts(baseline, change)` takes exactly two runs. A host calls it once for each change, and each call tests its primary score at 0.05. With k = 3 changes, the chance of at least one false "better" on the primary score grows to 1 - 0.95³ = 0.1426. The same class also tests the other scores when the primary score did not pass: in the probe of 2026-12-10, a change whose primary score was worse (p = 0, observed -0.2687) still got "better" on its two other scores (`~/.claude/scratch/reviews/repro-7746.md`, finding 1). The SciFact verdicts file shows the same: nDCG@10 is worse, and MRR and R@100 are still reported with a result.

1. **No family across changes.** `verdicts` takes one pair (`paired-verdicts.ts:69`), and the primary score is decided by its raw p (`paired-verdicts.ts:89`). Holm covers only the other scores of that one pair (`paired-verdicts.ts:100`). Nothing in the API can correct across k calls.
2. **No gate.** The other scores are tested, Holm-corrected and decided whatever the primary score's result is (`paired-verdicts.ts:95`). So over one pair, the primary score at 0.05 and the others at 0.05 can give a family-wise error rate of about 2 × 0.05. FDA 2022 says that "when an effect on the primary endpoint is shown, the secondary endpoints can be formally tested" (fda.txt:436), and that the overall error "should control for the primary and secondary endpoint families all together" (fda.txt:459).

Both gaps are one missing concept: the **family**, the set of tests whose combined chance of a false "better" or "worse" the comparison keeps at 0.05. The family-wise error rate (FWER) is that chance.

## The leaders

| Source                                                                                    | Design                                 | Family and procedure                                                                                                                   |
| ----------------------------------------------------------------------------------------- | -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| FDA, "Multiple Endpoints in Clinical Trials" (2022); Dmitrienko and Tamhane, gatekeeping  | doses against one placebo              | a primary family, then the secondary family only when the primary succeeds (serial gatekeeping), one overall alpha                     |
| Dunnett (1955); scipy `stats.dunnett`; R multcomp `contrMat(type = "Dunnett")`            | many-to-one                            | the k comparisons with the control, not all pairs                                                                                      |
| Bretz et al. (2009); graphicalMCP `graph_update`, `two_doses_two_primary_two_secondary()` | doses against one placebo              | each hypothesis holds a weight that flows to others along edges when it passes; the gate and the passing on between doses in one graph |
| Westfall and Young (1993), max-T                                                          | many-to-one or all pairs, by resamples | the maximum statistic over the family in each resample                                                                                 |
| Holm (1979)                                                                               | any family                             | step-down, assumption-free (fda.txt:1046)                                                                                              |
| PyTerrier `RenderFromPerQuery` (`pyterrier/_evaluation/_rendering.py:216`)                | one baseline                           | one family for each measure, across the non-baseline systems; any statsmodels method; no primary measure                               |
| ranx `compare` (`ranx/meta/compare.py`); Sakai, randomised Tukey HSD                      | all pairs                              | one family for each measure, across all pairs; no primary measure                                                                      |

"Many-to-one" and "all-pairs" are the names of R PMCMRplus (`kwManyOneDunnTest`, `kwAllPairsDunnTest`) and of multcomp's Dunnett and Tukey contrasts. No IR tool has a primary measure or a gate. That structure comes only from clinical trials, and it is the source to follow for a comparison that names a primary score and makes a ship decision (`~/.claude/scratch/research/retrieval-eval-correction-family.md`, Conflicts).

## Decision

1. **Two designs, two classes.** `ManyToOneVerdicts` compares k changes with one baseline: k tests, as Dunnett's family. `AllPairsVerdicts` compares every pair of k runs: k(k-1)/2 tests, as ranx and Sakai. All-pairs has no baseline field, and many-to-one has no list of pairs. A two-run comparison is many-to-one with one change, so no third class exists.
2. **The family of many-to-one is the k changes and their scores, tested with the graphical procedure of Bretz et al. (2009).** Each score of each change is a node that holds a share of the 0.05, its weight. When a node passes, its weight flows to other nodes along weighted edges, and the graph is updated by Algorithm 1 of Bretz et al. (2009), as graphicalMCP's `graph_update` does: w_l ← w_l + w_j · g_jl, and g_lm ← (g_lm + g_lj · g_jm) / (1 − g_lj · g_jl), or 0 when the denominator is 0 or less. `GraphicalBonferroni` of `@zukhruf/statistics` runs the procedure ([statistics ADR 0004](../../../statistics/docs/adr/0004-graphical-multiple-testing-lives-here-beside-holm-with-the-values-of-graphicalmcp.md)); `ManyToOneVerdicts` only builds the graph. The graph, with m tested secondary scores in change j and ε = 2⁻²⁰ (about 10⁻⁶; point 12):
   - The primary score P_j starts with weight 1 / k. Every secondary score starts with weight 0.
   - P_j passes 1 / m to each of its own secondary scores, and nothing to the other primary scores. With m = 0, or when P_j is observed worse (rule (c), point 3), it passes 1 / (k − 1) to each other primary score instead.
   - Each secondary score of change j but the last passes 1 / (m − 1) to each other secondary score of change j.
   - The last secondary score of change j passes (1 − ε) / (m − 1) to each other secondary score of change j and ε / (k − 1) to each other primary score. The ε edge carries weight on only once every other secondary score of change j has passed: the update then turns it into 1 / (k − 1). With m = 1 the edge to each other primary score is 1 / (k − 1) from the start. With k = 1 there is no other primary score: the last secondary score passes 1 / (m − 1) to each other one, and P_j with m = 0 has no edge.
   - With m = 2 this is graphicalMCP's `two_doses_two_primary_two_secondary()` (Xi and Bretz 2019, Fig. 6; `R/example_graphs.R:386-400`) from 2 changes to k. With m = 0 it gives Holm's decisions across the changes (point 12). With k = 1 it is "the primary score at 0.05, then Holm on the secondary scores at 0.05 only when the primary score is better", the two-run case of today with a gate.
3. **The gate, and rule (c) for a worse primary score.** A change's secondary scores get weight only from its primary score, so none of them can pass before it passes. Its gate is open when the primary score passes as **better**, and closed when it is worse, inconclusive or untested. A primary score that is **worse** hands its weight only to the other changes' primary scores, as Holm across the changes, and its own secondary scores never get weight: their adjusted p is 1. A procedure has no notion of the direction of a rejection, so the graph is built from the observed signs before `adjust`: the row of a primary score observed worse goes to the other primary scores. Only the row of a node that passes moves weight, and a primary score passes as worse exactly when it is observed worse, so this graph is the graph that decides the edges at the rejection. The simulation of 2026-12-10 (`~/.claude/scratch/research/sim-7746-worse.md`) compared three rules for a worse primary score on SciFact's per-query differences, k = 2 to 4, m = 0 to 2, effects of 1.5, 2.5 and 3.5 standard errors, correlation 0 and 0.5, 40,000 families per cell, 666 cells per rule: (a) the standard graph, where the worse primary score passes to its own secondary scores; (b) it passes nothing, the first build of this ADR; (c) it passes to the other primary scores only. All three keep the FWER at 0.05 or less in every cell (worst 0.0481 [0.0460, 0.0502], the global null at k = 2). (c) never has less power than (b), with up to +6.6 points on real primary scores and +7.3 on real secondary scores, and never less primary power than (a), with up to +6.4 points. With no secondary score (c) gives Holm's decisions: 0 of 20,000 random families differ. (a) wins only by claiming a secondary score "better" behind a primary score that is significantly worse, the symptom of the repro of 2026-12-10, in up to 0.90 of families when the trade-off is real and in up to 0.0104 as a false claim.
4. **Every tested score gets the adjusted p of the textbook sweep** (Bretz et al. 2011), `GraphicalBonferroni.adjust`: take the node with the smallest p / w, give it the adjusted p max(p / w, the previous adjusted p), capped at 1, remove it and update the graph; repeat. Each result is the graph's decision at 0.05, `GraphicalBonferroni#test(p, { alpha: 0.05 }).rejected`, which is graphicalMCP's: rejected when the adjusted p, rounded to 10 decimals, is at most 0.05 ([statistics ADR 0005](../../../statistics/docs/adr/0005-graphical-bonferroni-also-gives-the-rejections-of-graphicalmcp-at-alpha.md); point 12). A rejected score is better or worse by the sign of its observed difference, and one that is not rejected is inconclusive: `resultOf` of `paired-bootstrap.ts`, which `decide` also reads, so the level is the one `ALPHA`. Every secondary score is drawn and has a p, also behind a closed gate: a secondary score's weight comes only from its primary score, so the sweep takes it after its primary score, and its adjusted p is at least its primary score's. Behind an inconclusive primary score the graph does not reject it either; behind a worse one it is 1. A change whose primary score is untested has no node, so its secondary scores have no weight to get, and their adjusted p is 1.
5. **Why the FWER stays at 0.05 or less.** A graph whose start weights sum to 1 or less, with Bonferroni tests at each node, controls the FWER strongly (Bretz et al. 2009, by closed testing). The simulation of 2026-12-10 measured it for k = 2 to 4 with two secondary scores, on the real SciFact per-query differences (`~/.claude/scratch/research/sim-7746-procedures.md`, 54 configurations × 40,000 repetitions): the worst rate of any false "better" or "worse" is 0.0478 [0.0458, 0.0500], in the global null at k = 2, and the worst rate of a false "better" is 0.0238 [0.0223, 0.0253].
6. **k counts the changes whose primary score is tested, and m the secondary scores that are tested.** A change whose primary score is untested (no resample gave it a whole in both runs) has no p. It neither joins the graph nor widens its correction, as an untested score is left out of Holm today ([report ADR 0004](./report/0004-a-summary-interval-bootstraps-the-statistic-of-the-score-and-verdicts-of-many-scores-are-corrected-with-holm.md), status 2026-11-28, #6267). An untested secondary score is left out of its change's graph the same way, so m can differ from change to change.
7. **The gate opens on "better" only.** A change that is worse beyond chance on its primary score has no claim to make on the secondary scores. FDA tests the secondary endpoints "when an effect on the primary endpoint is shown" (fda.txt:436), and the effect is the one that the trial claims.
8. **A change's verdict depends on the other changes' results.** A change that passes on its primary score and on all its secondary scores hands its weight to the other primary scores. Adding a change flips at least one verdict in 1-28% of families with this procedure and in 1-22% with the split (option A): fewer flips when the added change is real (k = 1 → 2, z = 3.5: 0.0247 against 0.1037), more when it is null (k = 3 → 4, z = 2.5: 0.2813 against 0.2197). In both, a flip only ever loses a "better", never gains one. The report row names the family ("corrected for 3 changes"), so a reader knows the row is read with the others.
9. **The draws are in a fixed order.** Change by change, in the order of the changes: the primary score, then the secondary scores in their order. Every score is drawn before the sweep, so the draws of a seeded `PairedBootstrap` repeat.
10. **All-pairs has one score and one family.** `AllPairsVerdicts` takes one score. Its family is the k(k-1)/2 pairs that have a p, corrected with Holm at 0.05, as ranx and Sakai make one family for each measure. A host that wants a second score makes a second `AllPairsVerdicts`. All-pairs has no primary score and no gate.
11. **No correction option.** The procedure follows from the design, not from a free choice. retrieval-eval's comparison file drops its `correction: 'holm'` field.
12. **ε is 2⁻²⁰, and the values are graphicalMCP's, with Holm's decisions.** The draft named ε = 10⁻⁶. In floating point, the update that should turn the ε edge into 1 / (k − 1) gives ε / (1 − (1 − ε)), which with 10⁻⁶ is 0.99999999997124: change 2 of the test with two secondary scores read an adjusted p of 0.20000000000287557, not 0.2. With 2⁻²⁰, 1 − ε and 1 − (1 − ε) are exact, so the update of the ε edge gives 1 / (k − 1) to the last bit. The weight that the 1 / m and 1 / (m − 1) edges carry back is not exact: with k = 2 and m = 3, primary p 0.01 and 0.05, change 1's secondary scores at 0.001 and change 2's at 0.5, change 1 passes on all its scores and hands change 2's primary score a weight a hair below 1, so its p of 0.05 reads an adjusted p of 0.05000000000048254. graphicalMCP 0.3.1 gives the same bits, and still rejects it. A p of 0.05 is one `PairedBootstrap` returns (50 of 2000 resamples on one side), so a comparison of the adjusted p with 0.05 would read that score inconclusive, where graphicalMCP and the exact sweep read it better. The decision is therefore graphicalMCP's `rejected`: the adjusted p before the cap at 1, rounded to 10 decimals, at most 0.05 ([statistics ADR 0005](../../../statistics/docs/adr/0005-graphical-bonferroni-also-gives-the-rejections-of-graphicalmcp-at-alpha.md)). `GraphicalBonferroni` gives the values of graphicalMCP's `graph_test_shortcut` to the last bit, on the graphs of this ADR with rule (c) among others (statistics ADR 0004). With no secondary score the graph is Holm's graph, which gives the same decisions as `Holm` and values within 4 machine epsilons, relative (statistics ADR 0004): three changes with p 0.02, 0.03 and 0.04 read 0.060000000000000005 where Holm reads 0.06. Rounding can also put an adjusted p a hair below its raw p: k = 2, m = 3, change 1's secondary score of p 0.03 reads 0.029999999999986357, as the independent sweep of the review gives too. It moves no decision: the rounding to 10 decimals reads it as its raw p.
13. **Rule (c) has no paper.** A fixed graph with two-sided tests and the sign taken from the statistic, rule (a), is covered under independent statistics with a monotone likelihood ratio: Shaffer (1980) for Holm, and Finner (1999) for closed procedures, of which a Bretz graph is one. Our statistics are not independent: the scores of one change share the tests, and the changes share the baseline. Under dependence, directional Holm is open (Guo and Romano), and the fixed-sequence step from a worse primary score to its secondary scores, the step of rule (a), can exceed alpha (Grandhi et al.). No paper found treats edges that depend on the direction of a rejection. A coupling argument, unchecked by a statistician, says that (c) makes the same errors as the fixed graph built from the true signs, so it inherits what fixed graphs have. For our data the guarantee of every rule comes from the simulation of point 3, not from a theorem.

## The API

```ts title="packages/evals/src/scoring/many-to-one-verdicts.ts"
import type {
  PairedBootstrap,
  TestedVerdict,
  UntestedVerdict,
} from './paired-bootstrap.ts';
import type { Run } from './run.ts';

// A score and its direction, as PairedBootstrap.verdict reads them.
export type Score = {
  readonly name: string;
  readonly higherIsBetter: boolean;
};

// A run with the id that names it in the verdicts: the info.id of its RunLog,
// which Verdicts of ./report checks against the RunPair it renders.
export type IdentifiedRun = { readonly id: string; readonly run: Run };

type Decided = TestedVerdict['result']; // 'better' | 'worse' | 'inconclusive'

// A tested verdict, the adjusted p of the graph, and the result that the
// graph's test at 0.05 gives: inconclusive when it does not reject the score,
// else better or worse by the sign of the observed difference.
// verdict.p and verdict.result stay the raw ones of PairedBootstrap.
export type AdjustedVerdict<R extends Decided = Decided> = {
  readonly verdict: TestedVerdict;
  readonly adjusted: number;
  readonly result: R;
};

// A score that no resample gave a whole in both runs: no p, no adjusted p.
export type UntestedScore = {
  readonly verdict: UntestedVerdict;
  readonly result: 'untested';
};

export type SecondaryVerdict = AdjustedVerdict | UntestedScore;

type Ids = {
  readonly baseline: string;
  readonly change: string;
  // The changes whose primary score is tested: the k of the graph.
  readonly family: number;
};

// The primary score is better, so the graph passed its weight on to the
// change's tested secondary scores.
export type OpenGate = Ids & {
  readonly gate: 'open';
  readonly primary: AdjustedVerdict<'better'>;
  readonly secondaries: readonly SecondaryVerdict[];
};

// The primary score is worse, inconclusive or untested, so no secondary score
// can pass: each one's adjusted p is above its primary score's, or 1.
export type ClosedGate = Ids & {
  readonly gate: 'closed';
  readonly primary: AdjustedVerdict<'worse' | 'inconclusive'> | UntestedScore;
  readonly secondaries: readonly (
    AdjustedVerdict<'inconclusive'> | UntestedScore
  )[];
};

export type ChangeVerdicts = OpenGate | ClosedGate;

// Is each change better than the baseline beyond chance? The family is the
// changes whose primary score is tested and their tested secondary scores,
// in one graph of Bretz et al. (2009), whose adjusted p-values
// GraphicalBonferroni of @zukhruf/statistics gives: each primary score starts
// with 0.05 / k, a change's secondary scores get weight only from its primary
// score, a change that passes on all its scores hands its weight to the other
// primary scores, and a primary score observed worse hands its weight
// straight to the other primary scores (rule (c)). Two runs with different
// tests, a score that a run does not give, and two runs with one id are
// errors: PairedBootstrap throws the first two, and verdicts throws a
// RangeError for the third.
export class ManyToOneVerdicts {
  constructor(options: {
    readonly primary: Score;
    readonly secondaries: readonly Score[];
    readonly bootstrap: PairedBootstrap;
  });

  // One entry for each change, in the order of the changes.
  verdicts(runs: {
    readonly baseline: IdentifiedRun;
    readonly changes: readonly [IdentifiedRun, ...IdentifiedRun[]];
  }): readonly [ChangeVerdicts, ...ChangeVerdicts[]];
}
```

```ts title="packages/evals/src/scoring/all-pairs-verdicts.ts"
import type {
  AdjustedVerdict,
  IdentifiedRun,
  Score,
  UntestedScore,
} from './many-to-one-verdicts.ts';
import type { PairedBootstrap } from './paired-bootstrap.ts';

// The verdict of second against first: the paired difference is second − first.
export type PairVerdict = {
  readonly first: string;
  readonly second: string;
} & (AdjustedVerdict | UntestedScore);

// Does each run differ from each other run beyond chance on one score? The
// family is the pairs that have a p, corrected with Holm at 0.05.
export class AllPairsVerdicts {
  constructor(options: {
    readonly score: Score;
    readonly bootstrap: PairedBootstrap;
  });

  // The pairs (i, j) with i < j in the order of the runs: (0, 1), (0, 2),
  // ..., (1, 2), and so on. Two runs with one id are a RangeError.
  verdicts(
    runs: readonly [IdentifiedRun, IdentifiedRun, ...IdentifiedRun[]],
  ): readonly PairVerdict[];
}
```

```ts title="packages/evals/src/report/verdicts.ts (the signature only)"
// The verdicts of one change against the baseline. The pair's baseline and
// change logs must have the ids of the verdicts: a RangeError otherwise.
// Columns: score, baseline, change, difference, p, adjusted p, verdict. The
// claim names the family: "unicode61 is better than bm25 beyond chance on
// nDCG@10, corrected for 3 changes: +0.012 [+0.004, +0.020]; of the other 2
// scores, 1 better and 0 worse", or "No difference beyond chance on nDCG@10
// (+0.003 [-0.002, +0.008]); the other 2 scores are not beyond chance: the
// primary score did not pass".
export class Verdicts<Answer, C extends Weighted> implements Section {
  constructor(
    pair: RunPair<Answer, C>,
    options: { readonly verdicts: ChangeVerdicts },
  );
}
```

`PairedVerdicts`, `ComparisonVerdicts`, `PrimaryVerdict` and `CorrectedVerdict` are deleted, and `index.ts` exports the types above. `PairedBootstrap`, `TestedVerdict`, `UntestedVerdict` and `decide` do not change; `decide` reads its sign through `resultOf`, which `ManyToOneVerdicts` gives the rejection of the graph.

## Considered Options

| Option                                                                                                                             | Why it lost                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ---------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| (A) The split: each change gets 0.05 / k, its primary score at 0.05 / k and Holm on its secondary scores at 0.05 / k behind a gate | Valid, and never more powerful. In the simulation it has the same worst FWER as the graph (0.0478 [0.0458, 0.0500]) and gives the same verdicts in every cell but one: when the other changes pass on all their scores, the graph passes 3.0 to 6.6 points more real primary scores (k = 4, z = 3.5: 0.8987 against 0.8330) and 4.0 to 9.7 points more real secondary scores. With no secondary scores it is Bonferroni across the changes, where the graph is Holm. Its selling point, "a change's row reads alone", does not make verdicts steadier: adding a change flips at least one verdict in 1-22% of families with the split and in 1-28% with the graph. The split's flips come from k alone, so it flips as often when the added change is real (k = 1 → 2, z = 3.5: 0.1037, against 0.0247 for the graph). |
| (C) Holm across the changes on the primary score, then each open change's secondary scores at the level its primary passed at      | Not valid. Holm frees the alpha of a passed primary for the other primaries, and the gate spends the same alpha again on that change's secondary scores. Measured: a FWER of 0.0601 [0.0578, 0.0625] at k = 2, z = 3.5, correlation 0.5, with change 1 real on its primary score only. A larger effect drives it toward 0.075.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| A bootstrap max-T across the changes (Westfall-Young, the resampled Dunnett)                                                       | It needs a joint resample of all k + 1 runs on the same draw (`PairedBootstrap` draws one pair at a time), and a studentized statistic so that changes with different variances weigh the same: a ratio of sums has no standard error per resample without a second bootstrap. The gain over a Bonferroni weight of 0.05 / k is small for k = 2 to 4: Dunnett's two-sided critical value for k = 3 at correlation 0.5 is about 2.35, against 2.39 for Bonferroni (table values, not computed here).                                                                                                                                                                                                                                                                                                                    |
| Benjamini-Hochberg or Benjamini-Yekutieli (Ihemelandu and Ekstrand 2024)                                                           | They control the false discovery rate, not the FWER. A ship decision on a handful of changes needs the FWER (FDA 2022). FDR suits large exploratory sweeps.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| One Holm family across changes × scores (PyTerrier with several baselines)                                                         | No primary score and no gate: a secondary score competes with the primaries for the same alpha, and the ship decision has no lead score.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| One family for each score, across the changes (PyTerrier with one baseline)                                                        | No correction across the scores. FDA asks for the primary and secondary families "all together" (fda.txt:459).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| One class with `design: { kind: 'many-to-one', … } \| { kind: 'all-pairs', … }`                                                    | The two designs return different types, so the caller would narrow a union that it chose itself. Two classes give each design its own input and its own result.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Keep `PairedVerdicts` for two runs beside a class for many                                                                         | Two procedures for one question: many-to-one with one change is the two-run case. No backward compatibility.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| (a) a worse primary score passes to its own secondary scores, the standard graph; (b) it passes nothing, the first build           | (a) claims a secondary score "better" behind a significantly worse primary score, the bug of the repro, and loses up to 6.4 points of primary power to (c). (b) is dominated pathwise by (c): every claim of (b) is a claim of (c) in 200,000 random families, it loses up to 6.6 points of power, and it is not Holm with a worse primary score (point 3).                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `scores` and `primary: string` (today)                                                                                             | A primary score that is not one of the scores is a runtime `RangeError`. `primary: Score` and `secondaries: Score[]` make it unrepresentable.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| A gated score with no p, behind a closed gate (the first build)                                                                    | It hid the textbook adjusted p of the secondary scores: behind an inconclusive primary score the sweep gives each one an adjusted p, which the first build dropped with the primary score's weight, so later adjusted p-values above 0.05 were larger than the textbook ones (review of 2026-12-10, finding 2). A secondary score behind a closed gate now has its p and an adjusted p above 0.05, and the `gate` field and the `'inconclusive'` result say it cannot pass.                                                                                                                                                                                                                                                                                                                                            |
| One `ChangeVerdicts` type with one secondary union                                                                                 | A closed gate could then hold a secondary score that is better. The `gate` field splits the two states: an open gate holds any result, a closed gate only inconclusive or untested ones.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `changes: Run[]`, in order                                                                                                         | An empty list would be legal, and the verdicts would have no id for the report or for a verdicts file. A non-empty tuple of `IdentifiedRun` closes both.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| k counts every change, also one whose primary score is untested                                                                    | Valid and a little more conservative, but it contradicts the accepted rule for an untested score (report ADR 0004, #6267). One rule for the family in both places.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Randomised Tukey HSD for all-pairs (Sakai); ranx's Tukey                                                                           | Randomised Tukey HSD needs the same joint resample as max-T, and it is a randomization test, not the paired bootstrap of ADR 0004. ranx's `tukey_hsd` is scipy's one-way `tukey_hsd`, which ignores the pairing by test (research note, unproven).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |

## Consequences

- A host that compared two runs with `PairedVerdicts` now calls `ManyToOneVerdicts` with one change, and gives each run its id: the `info.id` of its `RunLog`. `new Verdicts(pair, { verdicts })` takes the verdicts of that one change and refuses a pair of other ids with a `RangeError`.
- A secondary score behind a closed gate is drawn and has its p and an adjusted p that the graph does not reject: its row reads "no difference", and the claim says why ("the other 2 scores are not beyond chance: the primary score did not pass"; "… is worse" after a worse primary score). An untested secondary score is counted apart: "of the other 2 scores, 1 not beyond chance and 1 untested: the primary score did not pass", or "the other 2 scores are untested".
- A secondary score's adjusted p is never below its primary score's, where Holm alone over the other scores could give a smaller one before.
- Every score is drawn, so a seeded bootstrap gives other numbers than the first build, which drew no score behind a closed gate.
- The column "Holm p" of `Verdicts` is "adjusted p", and the primary score's row has one too.
- A change's verdict can change when a change is added to its family; the claim names the family when it holds more than one change ("corrected for 3 changes").
- The consumers move after the release: retrieval-eval's `RunComparison` and verdicts file, mteb's `recipes/compare-runs`, agent-plugin's memory-curator eval, offers-evals' report page and agent-backlog's eval each build `ManyToOneVerdicts` in place of `PairedVerdicts`.

## Confirmation

- `src/scoring/many-to-one-verdicts.test.ts`: the gate (a primary score that is inconclusive or worse leaves its secondary score inconclusive at an adjusted p of 1; the repro of 2026-12-10 on 200 noisy tests reads inconclusive, not better); rule (c) with the review's cases (k = 2, p 0.01 worse and 0.04: change 2 is better at 0.04, as Holm; k = 3, p 0.001 worse, 0.02 and 0.024: 0.04 and 0.04; k = 2, m = 2: the worse change's secondary scores at 1, change 2 better at 0.04 on all three scores); six families whose adjusted p-values equal, to the last bit, those of an independent implementation of the sweep on the whole graph with rule (c) (the review's sweep with the row of a primary score observed worse sent to the other primary scores, `~/.claude/scratch/implement/evals-7746-a3/oracle.ts`), among them inconclusive primary scores with secondary scores, and the k = 2, m = 3 family of point 12 whose primary p of 0.05 reads 0.05000000000048254 and better, as graphicalMCP 0.3.1 gives it; the family of 3 changes; the weight that a change passing on all its scores hands on; the ε edge and the order of the draws (2400 indices); an untested primary score that leaves the family; two runs with one id; one change as the two-run comparison with Holm; and the types under `@ts-expect-error` (an open gate that is not better, a closed gate with a better secondary score, no change).
- Over 19,961 random families (k = 1 to 4, m = 0 to 3, 20% of scores observed worse, 3% untested), the package and the independent sweep with rule (c) give the same decision and the same adjusted p, to the last bit, on every tested score (`~/.claude/scratch/implement/evals-7746-a3/oracle.ts`).
- `src/scoring/all-pairs-verdicts.test.ts`: the three pairs of three runs as one Holm family, and two runs with one id.
- `src/report/verdicts.test.ts`: the rows and claims of a closed gate, with untested secondary scores counted apart, the family in the claim, and a pair of other ids.
- Each claim was proven by a mutation that the tests catch (the write-test skill's `mutate.mjs`, 15 mutations at run time and 2 in the type checker, 2026-12-10; then a decision by the adjusted p at most 0.05 instead of `rejected`, and a closed gate that counts its untested scores as not beyond chance).

## What is unproven

- The FWER and power numbers come from a paired t-test standing in for `PairedBootstrap`; it agrees with the percentile bootstrap on 98.9-99.6% of decisions at 0.025. The percentile bootstrap itself runs slightly liberal on SciFact's sparse noise, 0.053-0.057 at a level of 0.05 (2000 repetitions × 1000 resamples), and that applies to any FWER claim made with it. A run of the k = 3 all-real cell with the bootstrap end to end is not done.
- The graph is simulated only with two secondary scores per change. The rules for m = 1, m of 3 or more, and an m that differs between changes (points 2 and 6) follow the same shape but are not simulated, and the simulation had no untested score.
- Rule (c) is proven by the simulation only (point 13). Finner (1999)'s own conditions were not read, and a stress test with adversarial dependence (a secondary score that depends on the size of the primary score's statistic, Grandhi's construction) is not run. Splitting each two-sided test into two one-sided hypotheses has a guarantee under any dependence; its cost in power against (c) is not measured.
- The graph of `ManyToOneVerdicts` is compared with graphicalMCP through `GraphicalBonferroni`'s golden cases (statistics ADR 0004), which hold seven graphs of this ADR, and since statistics ADR 0005 also the k = 2, m = 3 family whose primary score reads 0.05000000000048254 and is rejected (point 12). The k = 2, m = 3 case whose adjusted p falls below its raw p (point 12) is not among them.
- Another graph, such as a primary score that passes part of its weight straight to the other primary scores, trades secondary power for primary power; it is not measured.
- The Dunnett and Bonferroni critical values (2.35 and 2.39) are from memory of Dunnett's table, not computed. That ranx's Tukey ignores the pairing is unproven.
- No report section renders all-pairs; ranx renders a table of systems by measures with the systems that each one beats, and no consumer asks for it yet.
- agent-plugin's memory-curator tests one choice against two runs ("as it ships" and the runner-up) with two raw p-values; one change against two baselines is not a design of this ADR. offers-evals' climb decides with a raised score and held scores, each at a raw 0.05: its own rule, which this ADR does not change.
- The nested `verdict.result` of an `AdjustedVerdict` stays the raw result of `PairedBootstrap`, beside the adjusted `result`. A renderer that reads the nested one reads an uncorrected claim.
