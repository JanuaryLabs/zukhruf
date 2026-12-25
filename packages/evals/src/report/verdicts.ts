import {
  type AdjustedVerdict,
  type Cell,
  type ChangeVerdicts,
  type Primitive,
  type RunPair,
  type Section,
  Table,
  type TestedVerdict,
  type UntestedScore,
  type Weighted,
  count,
  simultaneousNotation,
} from '../index.ts';
import { signed } from '../presentation/number-formats.ts';
import {
  cannotReject,
  difference,
  fixed,
  kept,
  plain,
  total,
  verdictCells,
} from './data-tables.ts';

type Result = TestedVerdict['result'];

// The labels of the two runs of the pair, as TestsMoved heads its columns
// with them: a claim names the change and the run it is compared with, since
// a page has one Verdicts for each change of a family.
type Labels = { readonly baseline: string; readonly change: string };

// ", corrected for 3 changes" when the family holds more than one change.
const corrected = (family: number) =>
  family > 1 ? `, corrected for ${count(family)} changes` : '';

const scores = (size: number) =>
  size === 1 ? 'the other score is' : `the other ${count(size)} scores are`;

// The observed difference of a tested score with its simultaneous interval,
// such as +0.024, simultaneous [+0.001, +0.049] at 97.5%: the interval that
// agrees with the verdict of the family (ADR 0019).
const differenceIn = (entry: AdjustedVerdict) =>
  `${signed(entry.verdict.difference.observed)}, simultaneous ${simultaneousNotation(entry.simultaneous)}`;

const ledOf = (
  { primary, family }: ChangeVerdicts,
  { baseline, change }: Labels,
): string => {
  const { name } = primary.verdict;
  if (primary.result === 'untested')
    return `${name} is untested for ${change} against ${baseline}: no resample gave it a whole in both runs`;
  if (primary.result === 'inconclusive')
    return `No difference of ${change} over ${baseline} beyond chance on ${name}${corrected(family)} (${differenceIn(primary)})`;
  return `${change} is ${primary.result} than ${baseline} beyond chance on ${name}${corrected(family)}: ${differenceIn(primary)}`;
};

const claimOf = (verdicts: ChangeVerdicts, labels: Labels): string => {
  const led = ledOf(verdicts, labels);
  const { secondaries } = verdicts;
  if (secondaries.length === 0) return led;
  const having = (result: Result | 'untested') =>
    verdicts.secondaries.filter((entry) => entry.result === result).length;
  const untested = having('untested');
  if (untested === secondaries.length)
    return `${led}; ${scores(secondaries.length)} untested`;
  if (verdicts.gate === 'closed') {
    const why = `the primary score ${verdicts.primary.result === 'worse' ? 'is worse' : 'did not pass'}`;
    if (untested === 0)
      return `${led}; ${scores(secondaries.length)} not beyond chance: ${why}`;
    return `${led}; of the other ${count(secondaries.length)} scores, ${count(secondaries.length - untested)} not beyond chance and ${count(untested)} untested: ${why}`;
  }
  const tally =
    untested === 0
      ? `${count(having('better'))} better and ${count(having('worse'))} worse`
      : `${count(having('better'))} better, ${count(having('worse'))} worse and ${count(untested)} untested`;
  const others = `${count(secondaries.length)} ${secondaries.length === 1 ? 'score' : 'scores'}`;
  return `${led}; of the other ${others}, ${tally}`;
};

// Is the change better than the baseline beyond chance, on each score? The
// verdicts are one change's of ManyToOneVerdicts (ADR 0013): its primary
// score, then each secondary score, each with the adjusted p of the family; a
// secondary score can pass only when the primary score is better. The pair's
// runs must be the verdicts' runs: the info.id of each log is the id of the
// verdicts, and a pair of other ids is a RangeError. The claim leads with the primary score,
// naming the change and the baseline by their labels in each result and, for
// a tested primary score, the family when it holds more than one change, and
// counts the secondary scores (report ADR 0002); its interval is the primary score's
// simultaneous interval, which agrees with the verdict of the family, where
// the marginal one may not (ADR 0019). Each row shows both intervals. An
// untested score, as Summary shows a bar it could not test, has a row with no
// difference and no p. Below the table, a note names each score whose test
// cannot reject it at its local level.
export class Verdicts<Answer, C extends Weighted> implements Section {
  readonly id = 'verdicts';
  readonly claim: string;
  readonly primitives: readonly Primitive[];

  constructor(
    pair: RunPair<Answer, C>,
    { verdicts }: { readonly verdicts: ChangeVerdicts },
  ) {
    const { baseline: from, change: to } = pair;
    if (from.info.id !== verdicts.baseline || to.info.id !== verdicts.change)
      throw new RangeError(
        `The pair compares "${to.info.id}" with "${from.info.id}", and the verdicts compare "${verdicts.change}" with "${verdicts.baseline}"`,
      );
    const baseline = pair.baseline.experiment();
    const change = pair.change.experiment();
    // A tested row shows the means its verdict carries, whose difference is
    // its observed one; an untested verdict has none, so its row shows the
    // runs' totals.
    const row = (entry: AdjustedVerdict | UntestedScore): Cell[] => {
      const { name } = entry.verdict;
      return [
        plain(name),
        ...('adjusted' in entry
          ? [
              plain(fixed(entry.verdict.means.baseline)),
              plain(fixed(entry.verdict.means.change)),
              plain(`${difference(entry.verdict)}${kept(entry.verdict)}`),
              plain(fixed(entry.verdict.p)),
              plain(fixed(entry.adjusted)),
              plain(simultaneousNotation(entry.simultaneous)),
            ]
          : [
              plain(total(baseline, name)),
              plain(total(change, name)),
              plain('—'),
              plain('—'),
              plain('—'),
              plain('—'),
            ]),
        verdictCells[entry.result],
      ];
    };
    this.claim = claimOf(verdicts, {
      baseline: pair.baseline.info.label,
      change: pair.change.info.label,
    });
    this.primitives = [
      new Table(
        [
          'score',
          'baseline',
          'change',
          'difference, marginal interval',
          'p',
          'adjusted p',
          'simultaneous interval',
          'verdict',
        ],
        [row(verdicts.primary), ...verdicts.secondaries.map(row)],
      ),
      ...[verdicts.primary, ...verdicts.secondaries].flatMap((entry) =>
        'adjusted' in entry ? cannotReject(entry.verdict.name, entry) : [],
      ),
    ];
  }
}
