import {
  type AdjustedVerdict,
  type Cell,
  type ChangeVerdicts,
  type Primitive,
  type Run,
  type RunPair,
  type Section,
  Table,
  type TestedVerdict,
  type UntestedScore,
  type Weighted,
} from '../index.ts';
import { fixed, kept, plain, signed } from './data-tables.ts';

type Result = TestedVerdict['result'];

// The labels of the two runs of the pair, as TestsMoved heads its columns
// with them: a claim of better or worse names the run that is better or
// worse, and the run it is compared with.
type Labels = { readonly baseline: string; readonly change: string };

// The verdict cell of each result: an inconclusive test reads "no
// difference" on the page.
const cells: Readonly<Record<Result | 'untested', Cell>> = {
  better: { text: 'better', tone: 'good' },
  worse: { text: 'worse', tone: 'bad' },
  inconclusive: { text: 'no difference', tone: 'neutral' },
  untested: { text: 'untested', tone: 'neutral' },
};

// change − baseline with its interval, such as +0.024 [+0.004, +0.046].
const difference = ({ difference: { observed, low, high } }: TestedVerdict) =>
  `${signed(observed)} [${signed(low)}, ${signed(high)}]`;

// The total of a score on a run; a total of no whole has no value, where
// Ratio.value would show SOB's 0 (#6267).
const total = (run: Run, name: string) =>
  fixed(run.total(name).ratio.quotient ?? Number.NaN);

// ", corrected for 3 changes" when the family holds more than one change.
const corrected = (family: number) =>
  family > 1 ? `, corrected for ${family} changes` : '';

const scores = (count: number) =>
  count === 1 ? 'the other score is' : `the other ${count} scores are`;

const ledOf = (
  { primary, family }: ChangeVerdicts,
  { baseline, change }: Labels,
): string => {
  const { name } = primary.verdict;
  if (primary.result === 'untested')
    return `${name} is untested: no resample gave it a whole in both runs`;
  if (primary.result === 'inconclusive')
    return `No difference beyond chance on ${name}${corrected(family)} (${difference(primary.verdict)})`;
  return `${change} is ${primary.result} than ${baseline} beyond chance on ${name}${corrected(family)}: ${difference(primary.verdict)}`;
};

const claimOf = (verdicts: ChangeVerdicts, labels: Labels): string => {
  const led = ledOf(verdicts, labels);
  const { secondaries } = verdicts;
  if (secondaries.length === 0) return led;
  const count = (counted: Result | 'untested') =>
    verdicts.secondaries.filter(({ result }) => result === counted).length;
  const untested = count('untested');
  if (untested === secondaries.length)
    return `${led}; ${scores(secondaries.length)} untested`;
  if (verdicts.gate === 'closed') {
    const why = `the primary score ${verdicts.primary.result === 'worse' ? 'is worse' : 'did not pass'}`;
    if (untested === 0)
      return `${led}; ${scores(secondaries.length)} not beyond chance: ${why}`;
    return `${led}; of the other ${secondaries.length} scores, ${secondaries.length - untested} not beyond chance and ${untested} untested: ${why}`;
  }
  const tally =
    untested === 0
      ? `${count('better')} better and ${count('worse')} worse`
      : `${count('better')} better, ${count('worse')} worse and ${untested} untested`;
  const others = `${secondaries.length} ${secondaries.length === 1 ? 'score' : 'scores'}`;
  return `${led}; of the other ${others}, ${tally}`;
};

// Is the change better than the baseline beyond chance, on each score? The
// verdicts are one change's of ManyToOneVerdicts (ADR 0013): its primary
// score, then each secondary score, each with the adjusted p of the family; a
// secondary score can pass only when the primary score is better. The pair's
// runs must be the verdicts' runs: the info.id of each log is the id of the
// verdicts, and a pair of other ids is a RangeError. The claim leads with the primary score,
// naming the change and the baseline by their labels when it is better or
// worse and the family when it holds more than one change, and counts the
// secondary scores (report ADR 0002). An untested score, as Summary shows a
// bar it could not test, has a row with no difference and no p.
export class Verdicts<Answer, C extends Weighted> implements Section {
  readonly id = 'verdicts';
  readonly claim: string;
  readonly primitives: readonly Primitive[];

  constructor(
    pair: RunPair<Answer, C>,
    { verdicts }: { readonly verdicts: ChangeVerdicts },
  ) {
    const ids = [pair.baseline.info.id, pair.change.info.id];
    if (ids[0] !== verdicts.baseline || ids[1] !== verdicts.change)
      throw new RangeError(
        `The pair compares "${ids[1]}" with "${ids[0]}", and the verdicts compare "${verdicts.change}" with "${verdicts.baseline}"`,
      );
    const baseline = pair.baseline.run();
    const change = pair.change.run();
    const row = (entry: AdjustedVerdict | UntestedScore): Cell[] => {
      const { name } = entry.verdict;
      return [
        plain(name),
        plain(total(baseline, name)),
        plain(total(change, name)),
        ...('adjusted' in entry
          ? [
              plain(`${difference(entry.verdict)}${kept(entry.verdict)}`),
              plain(fixed(entry.verdict.p)),
              plain(fixed(entry.adjusted)),
            ]
          : [plain('—'), plain('—'), plain('—')]),
        cells[entry.result],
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
          'difference',
          'p',
          'adjusted p',
          'verdict',
        ],
        [row(verdicts.primary), ...verdicts.secondaries.map(row)],
      ),
    ];
  }
}
