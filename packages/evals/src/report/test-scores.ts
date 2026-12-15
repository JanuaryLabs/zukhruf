import {
  Heatmap,
  type Primitive,
  type RunPair,
  type Section,
  Table,
  type Weighted,
  count,
} from '../index.ts';
import { signed } from '../presentation/number-formats.ts';
import { pairTests } from '../scoring/experiment.ts';
import type { TestEpochs } from '../scoring/test-epochs.ts';
import { fixed, plain } from './data-tables.ts';

// A test with its value of the score in each run, NaN in a run where it has
// none, and its gain: change − baseline, NaN when a run has no value.
type Scored = {
  readonly test: string;
  readonly baseline: number;
  readonly change: number;
  readonly gain: number;
};

// The value of a test on a score is the mean of its epochs, as in TestsMoved.
// A test that no epoch gives the score, or whose mean has no whole, has none:
// Ratio.value gives 0 there, and a page would read that 0 as a score (report
// ADR 0002).
const value = (epochs: TestEpochs, name: string) => {
  if (!epochs.gives(name)) return Number.NaN;
  const mean = epochs.mean(name);
  return mean.whole === 0 ? Number.NaN : mean.value;
};

const tests = (size: number) =>
  `${count(size)} ${size === 1 ? 'test' : 'tests'}`;

// How does each test score in each run? A heatmap of one row for each test and
// one column for each run, the baseline first, whose cell is the test's value
// of the score. The rows go from the test that gained most in the change to the
// one that lost most, ties by test id, and the tests without a value in both
// runs go last, by test id. A test moved when its two values differ at all, as
// in TestsMoved (report ADR 0007). The claim counts the tests that went up,
// went down and stayed, and says no more (report ADR 0002).
export class TestScores<Answer, C extends Weighted> implements Section {
  readonly id = 'test-scores';
  readonly claim: string;
  readonly primitives: readonly Primitive[];

  constructor(
    pair: RunPair<Answer, C>,
    {
      score,
    }: {
      // The name of one score, such as ndcg_at_10.
      readonly score: string;
    },
  ) {
    const baseline = pair.baseline.experiment();
    const change = pair.change.experiment();
    // Experiment#total throws for a score that no sample of a run gives, as in
    // Summary and TestsMoved, so a misspelt score is an error, not a heatmap
    // of empty cells.
    baseline.total(score);
    change.total(score);
    // RunPair has paired the tests, so the pairing does not throw here.
    const scored = pairTests(baseline, change, 'A run pair').map(
      ({ id, ...epochs }): Scored => {
        const before = value(epochs.baseline, score);
        const after = value(epochs.change, score);
        return {
          test: id,
          baseline: before,
          change: after,
          gain: after - before,
        };
      },
    );
    const rows = [
      ...scored
        .filter(({ gain }) => !Number.isNaN(gain))
        .toSorted((a, b) => b.gain - a.gain || a.test.localeCompare(b.test)),
      ...scored
        .filter(({ gain }) => Number.isNaN(gain))
        .toSorted((a, b) => a.test.localeCompare(b.test)),
    ];
    const columns = [pair.baseline.info.label, pair.change.info.label];
    this.claim = TestScores.#claim(
      score,
      pair.baseline.info.label,
      pair.change.info.label,
      rows,
    );
    this.primitives = [
      new Heatmap({
        rows: rows.map(({ test }) => test),
        columns,
        values: rows.map(({ baseline: before, change: after }) => [
          before,
          after,
        ]),
        table: new Table(
          ['test', ...columns, 'moved'],
          rows.map(({ test, baseline: before, change: after, gain }) => [
            plain(test),
            plain(fixed(before)),
            plain(fixed(after)),
            plain(Number.isNaN(gain) ? '—' : signed(gain)),
          ]),
        ),
      }),
    ];
  }

  static #claim(
    score: string,
    baseline: string,
    change: string,
    rows: readonly Scored[],
  ): string {
    const valued = rows.filter(({ gain }) => !Number.isNaN(gain));
    const missing = rows.length - valued.length;
    const without =
      missing === 0
        ? ''
        : `; ${tests(missing)} ${missing === 1 ? 'has' : 'have'} no value in both runs`;
    if (valued.length === 0)
      return `No test has a value of ${score} in both runs`;
    const up = valued.filter(({ gain }) => gain > 0).length;
    const down = valued.filter(({ gain }) => gain < 0).length;
    return `${change} scores higher than ${baseline} on ${score} on ${count(up)} of ${tests(valued.length)}, lower on ${count(down)} and the same on ${count(valued.length - up - down)}${without}`;
  }
}
