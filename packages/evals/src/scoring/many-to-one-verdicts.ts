import { GraphicalBonferroni } from '@zukhruf/statistics';

import {
  ALPHA,
  type Drawn,
  type IdentifiedExperiment,
  type PairedComparison,
  type TestedVerdict,
  type UntestedVerdict,
  resultOf,
} from './paired-comparison.ts';
import {
  type HalfLineInterval,
  type TwoSidedInterval,
  halfLineInterval,
  twoSidedInterval,
} from './simultaneous-interval.ts';

// A score and its direction, as PairedComparison.verdict reads them.
export type Score = {
  readonly name: string;
  readonly higherIsBetter: boolean;
};

type Decided = TestedVerdict['result'];

// A tested verdict, the adjusted p of the graph, the result of the graph's
// test at 0.05: inconclusive when it does not reject the score, else better
// or worse by the sign of the observed difference, and the simultaneous
// interval of change − baseline in the graph, which never contradicts the
// result (ADR 0019): a decided result, which the graph rejected, has a
// half-line from 0, and an inconclusive one an interval at its local level
// or none. verdict.p, verdict.result and verdict.difference, the marginal
// interval, stay the raw ones of PairedComparison. One type for each result,
// so a check of result also narrows simultaneous.
export type AdjustedVerdict<R extends Decided = Decided> = R extends Decided
  ? {
      readonly verdict: TestedVerdict;
      readonly adjusted: number;
      readonly result: R;
      readonly simultaneous: R extends 'inconclusive'
        ? TwoSidedInterval
        : HalfLineInterval;
    }
  : never;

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

// A score of a change and its verdict, as drawn.
type Scored = { readonly score: Score; readonly drawn: Drawn };

// The verdicts of one change, as drawn: its primary score, then each of its
// secondary scores in their order.
type DrawnChange = {
  readonly change: IdentifiedExperiment;
  readonly primary: Scored;
  readonly secondaries: readonly Scored[];
};

// A tested score as drawn.
export type TestedDrawn = Extract<Drawn, { readonly cut: unknown }>;

// A hypothesis of the graph: a tested score of a change.
type Node = {
  readonly change: number;
  readonly primary: boolean;
  readonly score: Score;
  readonly verdict: TestedVerdict;
};

// The adjusted p of a tested score in a graph, whether the graph's test at
// 0.05 rejects it, and its local level α_j (GraphicalBonferroni#test's
// levels).
export type Tested = {
  readonly adjusted: number;
  readonly rejected: boolean;
  readonly alpha: number;
};

// A score that is not a node of the graph, because its change's primary
// score is untested: it never gets weight.
export const outside: Tested = { adjusted: 1, rejected: false, alpha: 0 };

// The adjusted verdict of a tested score from its test in the graph: the
// result in the direction of the score, and the simultaneous interval that
// goes with it (ADR 0019).
export const adjustedVerdict = (
  { verdict, cut }: TestedDrawn,
  { adjusted, rejected, alpha }: Tested,
  higherIsBetter: boolean,
): AdjustedVerdict => {
  const { observed } = verdict.difference;
  const result = resultOf(rejected, observed, higherIsBetter);
  return result === 'inconclusive'
    ? {
        verdict,
        adjusted,
        result,
        simultaneous: twoSidedInterval(alpha, cut),
      }
    : { verdict, adjusted, result, simultaneous: halfLineInterval(observed) };
};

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
  const { adjusted, rejected, levels } = new GraphicalBonferroni({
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
          {
            adjusted: adjusted[at] ?? 1,
            rejected: rejected[at] ?? false,
            alpha: levels[at] ?? 0,
          },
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

  // One entry for each change, in the order of the changes. Each score of each
  // change draws from its own stream (PairedComparison), so its verdict does not
  // depend on the other scores and changes that the family holds (#8224).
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
      drawn: this.#comparison.draw(baseline, change, score.name, {
        higherIsBetter: score.higherIsBetter,
      }),
    });
    const drawn = (change: IdentifiedExperiment): DrawnChange => ({
      change,
      primary: draw(change, this.#primary),
      secondaries: this.#secondaries.map((score) => draw(change, score)),
    });
    const [head, ...tail] = changes;
    const all: readonly [DrawnChange, ...DrawnChange[]] = [
      drawn(head),
      ...tail.map(drawn),
    ];
    const nodes = all.flatMap(({ primary, secondaries }, change): Node[] =>
      'cut' in primary.drawn
        ? [primary, ...secondaries].flatMap(({ score, drawn }, at) =>
            'cut' in drawn
              ? [{ change, primary: at === 0, score, verdict: drawn.verdict }]
              : [],
          )
        : [],
    );
    const adjusted = adjustedOf(nodes);
    const family = nodes.filter(({ primary }) => primary).length;
    const adjustedScore = (score: Score, drawn: TestedDrawn): AdjustedVerdict =>
      adjustedVerdict(
        drawn,
        adjusted.get(drawn.verdict) ?? outside,
        score.higherIsBetter,
      );
    const verdictsOf = ({
      change,
      primary: { score, drawn: primary },
      secondaries,
    }: DrawnChange): ChangeVerdicts => {
      const ids = { baseline: baseline.id, change: change.id, family };
      // A closed gate's secondary score gets weight only after its primary
      // score, which the graph does not reject, or never; the sweep's running
      // maximum keeps its adjusted p at or above the primary score's, so the
      // graph does not reject it either way. A change whose
      // primary score is untested has no node in the graph, so its secondary
      // scores have an adjusted p of 1.
      const closed = secondaries.map(
        ({ drawn }): AdjustedVerdict<'inconclusive'> | UntestedScore => {
          if (!('cut' in drawn))
            return { verdict: drawn.verdict, result: 'untested' };
          const tested = adjusted.get(drawn.verdict) ?? outside;
          return {
            verdict: drawn.verdict,
            adjusted: tested.adjusted,
            result: 'inconclusive',
            simultaneous: twoSidedInterval(tested.alpha, drawn.cut),
          };
        },
      );
      if (!('cut' in primary))
        return {
          ...ids,
          gate: 'closed',
          primary: { verdict: primary.verdict, result: 'untested' },
          secondaries: closed,
        };
      const head = adjustedScore(score, primary);
      if (head.result !== 'better')
        return { ...ids, gate: 'closed', primary: head, secondaries: closed };
      return {
        ...ids,
        gate: 'open',
        primary: head,
        secondaries: secondaries.map(
          ({ score: secondary, drawn }): SecondaryVerdict =>
            'cut' in drawn
              ? adjustedScore(secondary, drawn)
              : { verdict: drawn.verdict, result: 'untested' },
        ),
      };
    };
    const [first, ...rest] = all;
    return [verdictsOf(first), ...rest.map(verdictsOf)];
  }
}
