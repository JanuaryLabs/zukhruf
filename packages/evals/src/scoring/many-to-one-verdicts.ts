import { GraphicalBonferroni } from '@zukhruf/statistics';

import type { Experiment } from './experiment.ts';
import {
  ALPHA,
  type PairedComparison,
  type TestedVerdict,
  type UntestedVerdict,
  type Verdict,
  resultOf,
} from './paired-comparison.ts';

// A score and its direction, as PairedComparison.verdict reads them.
export type Score = {
  readonly name: string;
  readonly higherIsBetter: boolean;
};

// An experiment with the id that names it in the verdicts: the info.id of its
// RunLog, which Verdicts of ./report checks against the RunPair it renders.
export type IdentifiedExperiment = {
  readonly id: string;
  readonly experiment: Experiment;
};

type Decided = TestedVerdict['result'];

// A tested verdict, the adjusted p of the graph, and the result of the
// graph's test at 0.05: inconclusive when it does not reject the score, else
// better or worse by the sign of the observed difference.
// verdict.p and verdict.result stay the raw ones of PairedComparison.
export type AdjustedVerdict<R extends Decided = Decided> = {
  readonly verdict: TestedVerdict;
  readonly adjusted: number;
  readonly result: R;
};

// An untested score (PairedComparison says when): no p, no adjusted p.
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

// The near-zero edge from the last secondary score of a change to each other
// primary score (Bretz et al. 2009; graphicalMCP's
// two_doses_two_primary_two_secondary): it carries weight on only once every
// other secondary score of its change has passed. It is 2⁻²⁰, about 10⁻⁶,
// so that 1 − ε and 1 − (1 − ε) are exact in floating point. The weight that
// the 1 / (m − 1) edges carry back is not: with m = 3 a primary score can
// end a hair below 1, so its adjusted p of a p of 0.05 is a few ulps above
// 0.05. The graph's test still rejects it (GraphicalBonferroni#test, as
// graphicalMCP decides), so a verdict reads rejected, not adjusted ≤ 0.05.
const EPSILON = 2 ** -20;

// A score of a change and its verdict.
type Scored = { readonly score: Score; readonly verdict: Verdict };

// The verdicts of one change, as drawn: its primary score, then each of its
// secondary scores in their order.
type Drawn = {
  readonly change: IdentifiedExperiment;
  readonly primary: Scored;
  readonly secondaries: readonly Scored[];
};

// A hypothesis of the graph: a tested score of a change.
type Node = {
  readonly change: number;
  readonly primary: boolean;
  readonly score: Score;
  readonly verdict: TestedVerdict;
};

// The adjusted p of a tested score in the graph, and whether the graph's test
// at 0.05 rejects it.
type Tested = { readonly adjusted: number; readonly rejected: boolean };

const decided = (
  {
    score,
    verdict,
  }: { readonly score: Score; readonly verdict: TestedVerdict },
  rejected: boolean,
): Decided =>
  resultOf(rejected, verdict.difference.observed, score.higherIsBetter);

// The adjusted p of each node and whether the graph's test at 0.05 rejects
// it, from the graph of ADR 0013, point 2, with k
// tested primary scores. A change's nodes are its primary score, then its m
// tested secondary scores. P_j starts with 1 / k and passes 1 / m to each
// of its secondary scores, or 1 / (k − 1) to each other primary score when
// m = 0 or when P_j is observed worse (rule (c), point 3): only the row of
// a node that passes moves weight, and P_j passes worse exactly when it is
// observed worse. Each secondary score but the last passes 1 / (m − 1) to
// each other one; the last passes (1 − ε) / (m − 1) to each other one and
// ε / (k − 1) to each other primary score, or 1 / (k − 1) when m = 1.
const adjustedOf = (
  nodes: readonly Node[],
): ReadonlyMap<TestedVerdict, Tested> => {
  if (nodes.length === 0) return new Map();
  const k = nodes.filter(({ primary }) => primary).length;
  const transitions = nodes.map((from) => {
    const own = nodes.filter((to) => !to.primary && to.change === from.change);
    const m = own.length;
    const others = (share: number) => (to: Node) =>
      to.primary && to.change !== from.change ? share / (k - 1) : 0;
    if (from.primary)
      return m === 0 || decided(from, true) === 'worse'
        ? nodes.map(others(1))
        : nodes.map((to) => (own.includes(to) ? 1 / m : 0));
    const last = own.at(-1) === from;
    return nodes.map((to) => {
      if (to === from) return 0;
      if (own.includes(to))
        return last && k > 1 ? (1 - EPSILON) / (m - 1) : 1 / (m - 1);
      return last ? others(m === 1 ? 1 : EPSILON)(to) : 0;
    });
  });
  const { adjusted, rejected } = new GraphicalBonferroni({
    weights: nodes.map(({ primary }) => (primary ? 1 / k : 0)),
    transitions,
  }).test(
    nodes.map(({ verdict }) => verdict.p),
    { alpha: ALPHA },
  );
  return new Map(
    nodes.map(
      ({ verdict }, at) =>
        [
          verdict,
          { adjusted: adjusted[at] ?? 1, rejected: rejected[at] ?? false },
        ] as const,
    ),
  );
};

// Is each change better than the baseline beyond chance? The family is the
// changes whose primary score is tested and their tested secondary scores, in
// one graph of Bretz et al. (2009), whose adjusted p-values GraphicalBonferroni
// of @zukhruf/statistics gives (ADR 0013): each primary score starts with 0.05
// / k, a change's secondary scores get weight only from its primary score, and
// a change that passes on all its scores hands its weight to the other primary
// scores. A primary score observed worse hands its weight straight to the other
// primary scores, so its secondary scores never get any (rule (c)). Two
// experiments with different tests, a score that an experiment does not give,
// and two experiments with one id are errors: PairedComparison throws the first
// two, and verdicts throws a RangeError for the third.
export class ManyToOneVerdicts {
  readonly #primary: Score;
  readonly #secondaries: readonly Score[];
  readonly #comparison: PairedComparison;

  constructor({
    primary,
    secondaries,
    comparison,
  }: {
    readonly primary: Score;
    readonly secondaries: readonly Score[];
    readonly comparison: PairedComparison;
  }) {
    this.#primary = primary;
    this.#secondaries = secondaries;
    this.#comparison = comparison;
  }

  // One entry for each change, in the order of the changes. The scores are
  // drawn change by change: the primary score, then the secondary scores in
  // their order, and for each score the bootstrap's draws, then the
  // permutation test's, so a seeded comparison repeats.
  verdicts({
    baseline,
    changes,
  }: {
    readonly baseline: IdentifiedExperiment;
    readonly changes: readonly [
      IdentifiedExperiment,
      ...IdentifiedExperiment[],
    ];
  }): readonly [ChangeVerdicts, ...ChangeVerdicts[]] {
    const seen = new Set<string>();
    for (const { id } of [baseline, ...changes]) {
      if (seen.has(id))
        throw new RangeError(
          `Two experiments have the id "${id}": each experiment of a comparison has its own id`,
        );
      seen.add(id);
    }
    const draw = (change: IdentifiedExperiment, score: Score): Scored => ({
      score,
      verdict: this.#comparison.verdict(
        baseline.experiment,
        change.experiment,
        score.name,
        {
          higherIsBetter: score.higherIsBetter,
        },
      ),
    });
    const drawn = (change: IdentifiedExperiment): Drawn => ({
      change,
      primary: draw(change, this.#primary),
      secondaries: this.#secondaries.map((score) => draw(change, score)),
    });
    const [head, ...tail] = changes;
    const all: readonly [Drawn, ...Drawn[]] = [drawn(head), ...tail.map(drawn)];
    const nodes = all.flatMap(({ primary, secondaries }, change): Node[] =>
      primary.verdict.result === 'untested'
        ? []
        : [primary, ...secondaries].flatMap(({ score, verdict }, at) =>
            verdict.result === 'untested'
              ? []
              : [{ change, primary: at === 0, score, verdict }],
          ),
    );
    const adjusted = adjustedOf(nodes);
    const family = nodes.filter(({ primary }) => primary).length;
    const of = (verdict: TestedVerdict): Tested =>
      adjusted.get(verdict) ?? { adjusted: 1, rejected: false };
    const verdictsOf = ({
      change,
      primary: { score, verdict: primary },
      secondaries,
    }: Drawn): ChangeVerdicts => {
      const ids = { baseline: baseline.id, change: change.id, family };
      // A closed gate's secondary score gets weight only after its primary
      // score, which the graph does not reject, or never; the sweep's running
      // maximum keeps its adjusted p at or above the primary score's, so the
      // graph does not reject it either way. A change whose
      // primary score is untested has no node in the graph, so its secondary
      // scores have an adjusted p of 1.
      const closed = secondaries.map(
        ({ verdict }): AdjustedVerdict<'inconclusive'> | UntestedScore =>
          verdict.result === 'untested'
            ? { verdict, result: 'untested' }
            : {
                verdict,
                adjusted: of(verdict).adjusted,
                result: 'inconclusive',
              },
      );
      if (primary.result === 'untested')
        return {
          ...ids,
          gate: 'closed',
          primary: { verdict: primary, result: 'untested' },
          secondaries: closed,
        };
      const { adjusted: value, rejected } = of(primary);
      const result = decided({ score, verdict: primary }, rejected);
      if (result !== 'better')
        return {
          ...ids,
          gate: 'closed',
          primary: { verdict: primary, adjusted: value, result },
          secondaries: closed,
        };
      return {
        ...ids,
        gate: 'open',
        primary: { verdict: primary, adjusted: value, result },
        secondaries: secondaries.map(
          ({ score: secondary, verdict }): SecondaryVerdict => {
            if (verdict.result === 'untested')
              return { verdict, result: 'untested' };
            const tested = of(verdict);
            return {
              verdict,
              adjusted: tested.adjusted,
              result: decided({ score: secondary, verdict }, tested.rejected),
            };
          },
        ),
      };
    };
    const [first, ...rest] = all;
    return [verdictsOf(first), ...rest.map(verdictsOf)];
  }
}
