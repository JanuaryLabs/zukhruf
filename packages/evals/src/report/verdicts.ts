import {
  type Cell,
  type ComparisonVerdicts,
  type CorrectedVerdict,
  type PrimaryVerdict,
  type Primitive,
  type Run,
  type RunPair,
  type Section,
  Table,
  type TestedVerdict,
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

// Is the change better than the baseline beyond chance, on each score? The
// verdicts are PairedVerdicts' on the two runs of the pair: the primary score
// tested alone, the others corrected with Holm (report ADR 0004, point 3).
// The claim leads with the primary score, naming the change and the baseline
// by their labels when it is better or worse, and counts the others (report
// ADR 0002). An untested score, as Summary shows a bar it could not test, has
// a row with no difference and no p.
export class Verdicts<Answer, C extends Weighted> implements Section {
  readonly id = 'verdicts';
  readonly claim: string;
  readonly primitives: readonly Primitive[];

  constructor(
    pair: RunPair<Answer, C>,
    { verdicts }: { readonly verdicts: ComparisonVerdicts },
  ) {
    const baseline = pair.baseline.run();
    const change = pair.change.run();
    const row = (
      entry: PrimaryVerdict | CorrectedVerdict,
      holm: string,
    ): Cell[] => [
      plain(entry.verdict.name),
      plain(total(baseline, entry.verdict.name)),
      plain(total(change, entry.verdict.name)),
      ...(entry.result === 'untested'
        ? [plain('—'), plain('—'), plain('—')]
        : [
            plain(`${difference(entry.verdict)}${kept(entry.verdict)}`),
            plain(fixed(entry.verdict.p)),
            plain(holm),
          ]),
      cells[entry.result],
    ];
    this.claim = Verdicts.#claim(verdicts, {
      baseline: pair.baseline.info.label,
      change: pair.change.info.label,
    });
    this.primitives = [
      new Table(
        ['score', 'baseline', 'change', 'difference', 'p', 'Holm p', 'verdict'],
        [
          row(verdicts.primary, '—'),
          ...verdicts.others.map((other) =>
            row(other, other.result === 'untested' ? '—' : fixed(other.holm)),
          ),
        ],
      ),
    ];
  }

  static #claim(
    { primary, others }: ComparisonVerdicts,
    labels: Labels,
  ): string {
    const led = Verdicts.#led(primary, labels);
    if (others.length === 0) return led;
    const count = (counted: Result | 'untested') =>
      others.filter((other) => other.result === counted).length;
    const untested = count('untested');
    const scores = `${others.length} ${others.length === 1 ? 'score' : 'scores'}`;
    if (untested === others.length)
      return `${led}; the other ${others.length === 1 ? 'score is' : `${scores} are`} untested`;
    const tally =
      untested === 0
        ? `${count('better')} better and ${count('worse')} worse`
        : `${count('better')} better, ${count('worse')} worse and ${untested} untested`;
    return `${led}; of the other ${scores}, after Holm, ${tally}`;
  }

  static #led(primary: PrimaryVerdict, { baseline, change }: Labels): string {
    const { name } = primary.verdict;
    if (primary.result === 'untested')
      return `${name} is untested: no resample gave it a whole in both runs`;
    if (primary.result === 'inconclusive')
      return `No difference beyond chance on ${name} (${difference(primary.verdict)})`;
    return `${change} is ${primary.result} than ${baseline} beyond chance on ${name}: ${difference(primary.verdict)}`;
  }
}
