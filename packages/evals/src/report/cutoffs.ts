import {
  type Bootstrap,
  Line,
  type Primitive,
  type RunLog,
  RunPair,
  type Section,
  Table,
  type Weighted,
  count,
} from '../index.ts';
import { plain, withEnds, withKept } from './data-tables.ts';
import { type Numbers, measure } from './part.ts';

// One run and its numbers at each cut-off, in the order of the cut-offs.
type Measured = {
  readonly label: string;
  readonly numbers: readonly Numbers[];
};

const shown = ({ value, ends }: Numbers) => withEnds(value, ends);

// How does a score grow as a reader reads further down the list? A line with
// one step for each cut-off k, labelled "@k", and one series for each run, the
// baseline first, whose value at a step is the run's total of `${score}@${k}`
// with its interval, as trec_eval prints a measure at each cut-off. The name
// at a cut-off is ir_measures' `measure@k`, the name that each measure of
// ./ranking prints: R@10 for new RankedRecall({ k: 10 }). The value is
// Experiment#total and the interval Bootstrap's
// (measure), drawn run by run and cut-off by cut-off, so the bootstrap keeps
// its state across the calls. A cut-off where a run has no value is a gap in
// its series. The claim says no more than its numbers (report ADR 0002, report
// ADR 0007).
export class Cutoffs<Answer, C extends Weighted> implements Section {
  readonly id = 'cutoffs';
  readonly claim: string;
  readonly primitives: readonly Primitive[];

  constructor(
    input: RunLog<Answer, C> | RunPair<Answer, C>,
    {
      score,
      cutoffs,
      bootstrap,
    }: {
      // The name of the score before its cut-off, as ir_measures prints it,
      // such as R for R@10 or Success(rel=2) for Success(rel=2)@5.
      readonly score: string;
      // The k of each step, in the order they are drawn, such as MTEB's
      // 1, 3, 5, 10, 20, 100, 1000.
      readonly cutoffs: readonly number[];
      readonly bootstrap: Bootstrap;
    },
  ) {
    if (cutoffs.length === 0)
      throw new RangeError('A Cutoffs section needs a cut-off to show');
    const wrong = cutoffs.filter((k) => !Number.isInteger(k) || k < 1);
    if (wrong.length > 0)
      throw new RangeError(
        `A cut-off is a positive whole number, not ${wrong.join(', ')}`,
      );
    const names = cutoffs.map((k) => `${score}@${k}`);
    // Experiment#total throws for a score that no sample of a run gives, as in
    // Summary and Trend, so a misspelt score or a cut-off that the scorers do
    // not give is an error, not a line of gaps.
    const measureRun = (log: RunLog<Answer, C>): Measured => {
      const experiment = log.experiment();
      for (const name of names) experiment.total(name);
      return {
        label: log.info.label,
        numbers: names.map((name) =>
          measure(log, log.samples, name, bootstrap),
        ),
      };
    };
    const baseline = measureRun(
      input instanceof RunPair ? input.baseline : input,
    );
    const change =
      input instanceof RunPair ? measureRun(input.change) : undefined;
    const measured = change === undefined ? [baseline] : [baseline, change];
    const steps = cutoffs.map((k) => `@${k}`);
    this.claim = Cutoffs.#claim(score, steps, baseline, change);
    this.primitives = [
      new Line({
        steps,
        series: measured.map(({ label, numbers }) => ({
          label,
          values: numbers.map(({ value, ends }) => ({ value, ends })),
        })),
        table: new Table(
          ['cut-off', ...measured.map(({ label }) => label)],
          steps.map((step, index) => [
            plain(step),
            ...measured.flatMap(({ numbers }) =>
              numbers
                .slice(index, index + 1)
                .map((entry) => plain(withKept(entry))),
            ),
          ]),
        ),
      }),
    ];
  }

  static #claim(
    score: string,
    steps: readonly string[],
    baseline: Measured,
    change: Measured | undefined,
  ): string {
    if (change === undefined) {
      const valued = steps.flatMap((step, index) =>
        baseline.numbers
          .slice(index, index + 1)
          .filter(({ value }) => !Number.isNaN(value))
          .map((numbers) => ({ step, numbers })),
      );
      const first = valued.at(0);
      const last = valued.at(-1);
      if (first === undefined || last === undefined)
        return `${score} has no value at any cut-off on ${baseline.label}`;
      if (valued.length === 1)
        return `${score} has a value at one cut-off only on ${baseline.label}: ${shown(first.numbers)} at ${first.step}`;
      return `${score} goes from ${shown(first.numbers)} at ${first.step} to ${shown(last.numbers)} at ${last.step} on ${baseline.label}`;
    }
    const both = steps.flatMap((step, index) => {
      const before = baseline.numbers.at(index);
      const after = change.numbers.at(index);
      return before === undefined ||
        after === undefined ||
        Number.isNaN(before.value) ||
        Number.isNaN(after.value)
        ? []
        : [{ step, before, after }];
    });
    const last = both.at(-1);
    if (last === undefined)
      return `No cut-off has a value of ${score} on both ${baseline.label} and ${change.label}`;
    const higher = both.filter(
      ({ before, after }) => after.value > before.value,
    ).length;
    const lower = both.filter(
      ({ before, after }) => after.value < before.value,
    ).length;
    return `${change.label} has a higher ${score} than ${baseline.label} at ${count(higher)} of ${count(both.length)} cut-offs and a lower one at ${count(lower)}; at ${last.step}, ${shown(last.after)} against ${shown(last.before)}`;
  }
}
