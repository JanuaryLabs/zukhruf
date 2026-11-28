import {
  type Primitive,
  RunLog,
  type Sample,
  type Section,
  Table,
} from '../index.ts';
import { runTests, testUnit } from '../scoring/run.ts';
import { fixed, percent, plain, signed } from './data-tables.ts';
import { barSlice } from './part.ts';
import type { Score, Slice } from './summary.ts';

// The test that moves a row most when it is left out.
type Mover = {
  readonly test: string;
  // The test's part of the row's whole: its weight in the ratio of sums.
  readonly share: number;
  // The test's own value, the mean of its epochs.
  readonly value: number;
  // The row's value over every other test.
  readonly without: number;
};

// A row has no mover when fewer than two of its tests have a whole, since
// leaving the one out leaves no value.
type Row = {
  readonly label: string;
  readonly value: number;
  readonly mover: Mover | undefined;
};

const dashes = [plain('—'), plain('—'), plain('—'), plain('—'), plain('—')];

// Does one test carry a score? For each row of Summary (each score over the
// run, and a score whose bar is on a slice also on that slice), the test whose
// leaving out moves the row's value most, with its share of the row's whole,
// its own value and the row's value without it: the leave-one-out influence
// of R boot's jack.after.boot (Efron 1992) and of statsmodels' OLSInfluence.
// The value is Run#total, a ratio of sums of each test's unit (the mean of its
// epochs times its weight), so the value without a test is the sums less its
// unit, exact, with no resampling. The tests are ranked by how far the value
// moves, not by share: a heavy test whose own value is near the row's moves
// it little, and a lighter one far from it moves it more (report ADR 0006).
// The claim reads the first score over the run and says no more than its
// numbers (report ADR 0002).
export class Influence<Answer, C> implements Section {
  readonly id = 'influence';
  readonly claim: string;
  readonly primitives: readonly Primitive[];

  constructor(
    log: RunLog<Answer, C>,
    {
      scores,
      slices,
    }: {
      readonly scores: readonly Score[];
      readonly slices: readonly Slice<Answer, C>[];
    },
  ) {
    // Run#total throws for a score that no sample of the run gives, as in
    // Summary, so a misspelt score is an error, not a row of dashes.
    const run = log.run();
    for (const { name } of scores) run.total(name);
    const rows = scores.flatMap((score) => {
      const whole = Influence.#row(log, score.name, score.name, log.samples);
      const onSlice = barSlice(score, slices);
      return onSlice === undefined
        ? [whole]
        : [
            whole,
            Influence.#row(
              log,
              onSlice.label,
              score.name,
              log.samples.filter(onSlice.keeps),
            ),
          ];
    });
    const [head] = rows;
    if (head === undefined)
      throw new RangeError('An Influence section needs a score to show');
    this.claim = Influence.#claim(head);
    this.primitives = [
      new Table(
        [
          'score',
          'value',
          'test',
          'share',
          'its value',
          'without it',
          'change',
        ],
        rows.map(({ label, value, mover }) => [
          plain(label),
          plain(fixed(value)),
          ...(mover === undefined
            ? dashes
            : [
                plain(mover.test),
                plain(percent(mover.share)),
                plain(fixed(mover.value)),
                plain(fixed(mover.without)),
                plain(signed(mover.without - value)),
              ]),
        ]),
      ),
    ];
  }

  // A row of no sample that gives the score, or of no whole, has no value
  // (report ADR 0002), so no test can be left out of it.
  static #row<Answer, C>(
    log: RunLog<Answer, C>,
    label: string,
    name: string,
    samples: readonly Sample<Answer, C>[],
  ): Row {
    const none = { label, value: Number.NaN, mover: undefined };
    if (!samples.some(({ scorecard }) => scorecard.ratios.has(name)))
      return none;
    const run = new RunLog(log.info, samples).run();
    const { part, whole } = run.total(name).ratio;
    if (whole === 0) return none;
    const value = part / whole;
    const movers = [...runTests(run)].flatMap(([test, epochs]): Mover[] => {
      const unit = testUnit(epochs, name);
      const rest = whole - unit.whole;
      if (unit.whole === 0 || rest === 0) return [];
      return [
        {
          test,
          share: unit.whole / whole,
          value: unit.part / unit.whole,
          without: (part - unit.part) / rest,
        },
      ];
    });
    const mover = movers.reduce<Mover | undefined>(
      (most, next) =>
        most === undefined ||
        Math.abs(next.without - value) > Math.abs(most.without - value)
          ? next
          : most,
      undefined,
    );
    return { label, value, mover };
  }

  static #claim({ label, value, mover }: Row): string {
    if (Number.isNaN(value))
      return `${label} has no value, so no test can be left out`;
    if (mover === undefined)
      return `${label} has one test with a whole, so no test can be left out`;
    // As the page prints it: a move below 0.0005 reads as none.
    if (fixed(mover.without) === fixed(value))
      return `No test moves ${label} when it is left out: it stays ${fixed(value)}`;
    return `Leaving out ${mover.test} (${percent(mover.share)} of the whole) moves ${label} most, from ${fixed(value)} to ${fixed(mover.without)}`;
  }
}
