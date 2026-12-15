import {
  type Primitive,
  RunLog,
  RunPair,
  type Sample,
  type Section,
  Table,
  type Weighted,
} from '../index.ts';
import { percent, signed } from '../presentation/number-formats.ts';
import { experimentTests, pairTests, testUnit } from '../scoring/experiment.ts';
import { fixed, plain } from './data-tables.ts';
import { barSlice } from './part.ts';
import type { Score, Slice } from './summary.ts';

// The test that moves a row of one run most when it is left out.
type Mover = {
  readonly test: string;
  // The test's part of the row's whole: its weight in the ratio of sums.
  readonly share: number;
  // The test's own value, the mean of its epochs.
  readonly value: number;
  // The row's value over every other test.
  readonly without: number;
  readonly move: number;
};

// A row has no mover when fewer than two of its tests have a whole, since
// leaving the one out leaves no value.
type Row = {
  readonly label: string;
  readonly value: number;
  readonly mover: Mover | undefined;
};

// The test that moves a row's difference, change less baseline, most when it
// is left out of both runs.
type PairMover = {
  readonly test: string;
  // The test's part of the wholes of both runs.
  readonly share: number;
  readonly baseline: number;
  readonly change: number;
  // The difference over every other test.
  readonly without: number;
  readonly move: number;
};

type PairRow = {
  readonly label: string;
  readonly difference: number;
  readonly mover: PairMover | undefined;
};

const dashes = (count: number) =>
  Array.from({ length: count }, () => plain('—'));

// Does one test carry a score? For each row of Summary (each score over the
// run, and a score whose bar is on a slice also on that slice), the test whose
// leaving out moves the row's value most, with its share of the row's whole,
// its own value and the row's value without it: the leave-one-out influence of
// R boot's jack.after.boot (Efron 1992) and of statsmodels' OLSInfluence. The
// value is Experiment#total, a ratio of sums of each test's unit (the mean of
// its epochs times its weight), so the value without a test is the sums less
// its unit, exact, with no resampling. The tests are ranked by how far the
// value moves, not by share: a heavy test whose own value is near the row's
// moves it little, and a lighter one far from it moves it more (report ADR
// 0006). Of a run pair, the same for the difference, change less baseline, that
// Verdicts tests: the test whose leaving out of both runs moves it most, so a
// page says when one test carries a lead (#6462). The claim reads the first
// score over the run and says no more than its numbers (report ADR 0002).
export class Influence<Answer, C extends Weighted> implements Section {
  readonly id = 'influence';
  readonly claim: string;
  readonly primitives: readonly Primitive[];

  constructor(
    input: RunLog<Answer, C> | RunPair<Answer, C>,
    {
      scores,
      slices,
    }: {
      readonly scores: readonly Score[];
      readonly slices: readonly Slice<Answer, C>[];
    },
  ) {
    // Experiment#total throws for a score that no sample of a run gives, as in
    // Summary, so a misspelt score is an error, not a row of dashes.
    const logs =
      input instanceof RunPair ? [input.baseline, input.change] : [input];
    for (const log of logs) {
      const experiment = log.experiment();
      for (const { name } of scores) experiment.total(name);
    }
    if (input instanceof RunPair) {
      const rows = Influence.#rows(scores, slices, (label, name, keeps) =>
        Influence.#pairRow(input, label, name, keeps),
      );
      this.claim = Influence.#pairClaim(rows, {
        baseline: input.baseline.info.label,
        change: input.change.info.label,
      });
      this.primitives = [
        new Table(
          [
            'score',
            'difference',
            'test',
            'share',
            'baseline',
            'change',
            'without it',
            'move',
          ],
          rows.map(({ label, difference, mover }) => [
            plain(label),
            plain(Number.isNaN(difference) ? '—' : signed(difference)),
            ...(mover === undefined
              ? dashes(6)
              : [
                  plain(mover.test),
                  plain(percent(mover.share)),
                  plain(fixed(mover.baseline)),
                  plain(fixed(mover.change)),
                  plain(signed(mover.without)),
                  plain(signed(mover.move)),
                ]),
          ]),
        ),
      ];
      return;
    }
    const rows = Influence.#rows(scores, slices, (label, name, keeps) =>
      Influence.#row(input, label, name, input.samples.filter(keeps)),
    );
    this.claim = Influence.#claim(rows);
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
            ? dashes(5)
            : [
                plain(mover.test),
                plain(percent(mover.share)),
                plain(fixed(mover.value)),
                plain(fixed(mover.without)),
                plain(signed(mover.move)),
              ]),
        ]),
      ),
    ];
  }

  // The rows of Summary: each score over the run, and a score whose bar is on
  // a slice also on that key.
  static #rows<Answer, C extends Weighted, R>(
    scores: readonly Score[],
    slices: readonly Slice<Answer, C>[],
    row: (
      label: string,
      name: string,
      keeps: (sample: Sample<Answer, C>) => boolean,
    ) => R,
  ): readonly [R, ...R[]] {
    const scoreRows = (score: Score): readonly [R, ...R[]] => {
      const whole = row(score.name, score.name, () => true);
      const onSlice = barSlice(score, slices);
      return onSlice === undefined
        ? [whole]
        : [whole, row(onSlice.label, score.name, onSlice.keeps)];
    };
    const [first, ...rest] = scores;
    if (first === undefined)
      throw new RangeError('An Influence section needs a score to show');
    return [...scoreRows(first), ...rest.flatMap(scoreRows)];
  }

  // The mover that moves the row farthest; the first of equal moves.
  static #most<M extends { readonly move: number }>(
    movers: readonly M[],
  ): M | undefined {
    return movers.reduce<M | undefined>(
      (most, next) =>
        most === undefined || Math.abs(next.move) > Math.abs(most.move)
          ? next
          : most,
      undefined,
    );
  }

  // A row of no sample that gives the score, or of no whole, has no value
  // (report ADR 0002), so no test can be left out of it.
  static #row<Answer, C extends Weighted>(
    log: RunLog<Answer, C>,
    label: string,
    name: string,
    samples: readonly Sample<Answer, C>[],
  ): Row {
    const none = { label, value: Number.NaN, mover: undefined };
    if (!samples.some(({ scorecard }) => scorecard.ratios.has(name)))
      return none;
    const experiment = new RunLog(log.info, samples).experiment();
    const { part, whole } = experiment.total(name).ratio;
    if (whole === 0) return none;
    const value = part / whole;
    const movers = [...experimentTests(experiment)].flatMap(
      ([test, epochs]): Mover[] => {
        const unit = testUnit(epochs, name);
        const rest = whole - unit.whole;
        if (unit.whole === 0 || rest === 0) return [];
        const without = (part - unit.part) / rest;
        return [
          {
            test,
            share: unit.whole / whole,
            value: unit.part / unit.whole,
            without,
            move: without - value,
          },
        ];
      },
    );
    return { label, value, mover: Influence.#most(movers) };
  }

  // A row where either run has no sample that gives the score, or no whole,
  // has no difference. A test with no whole in either run moves nothing, and
  // one that holds the whole of a run leaves no difference without it.
  static #pairRow<Answer, C extends Weighted>(
    pair: RunPair<Answer, C>,
    label: string,
    name: string,
    keeps: (sample: Sample<Answer, C>) => boolean,
  ): PairRow {
    const none = { label, difference: Number.NaN, mover: undefined };
    const baseline = pair.baseline.samples.filter(keeps);
    const change = pair.change.samples.filter(keeps);
    if (
      ![baseline, change].every((samples) =>
        samples.some(({ scorecard }) => scorecard.ratios.has(name)),
      )
    )
      return none;
    const before = new RunLog(pair.baseline.info, baseline).experiment();
    const after = new RunLog(pair.change.info, change).experiment();
    const b = before.total(name).ratio;
    const c = after.total(name).ratio;
    if (b.whole === 0 || c.whole === 0) return none;
    const difference = c.part / c.whole - b.part / b.whole;
    const movers = pairTests(before, after, 'An Influence section').flatMap(
      (test): PairMover[] => {
        const bu = testUnit(test.baseline, name);
        const cu = testUnit(test.change, name);
        const bRest = b.whole - bu.whole;
        const cRest = c.whole - cu.whole;
        if ((bu.whole === 0 && cu.whole === 0) || bRest === 0 || cRest === 0)
          return [];
        const without = (c.part - cu.part) / cRest - (b.part - bu.part) / bRest;
        return [
          {
            test: test.id,
            share: (bu.whole + cu.whole) / (b.whole + c.whole),
            baseline: bu.quotient ?? Number.NaN,
            change: cu.quotient ?? Number.NaN,
            without,
            move: without - difference,
          },
        ];
      },
    );
    return { label, difference, mover: Influence.#most(movers) };
  }

  static #claim([{ label, value, mover }]: readonly [Row, ...Row[]]): string {
    if (Number.isNaN(value))
      return `${label} has no value, so no test can be left out`;
    if (mover === undefined)
      return `${label} has one test with a whole, so no test can be left out`;
    // As the page prints it: a move below 0.0005 reads as none.
    if (fixed(mover.without) === fixed(value))
      return `No test moves ${label} when it is left out: it stays ${fixed(value)}`;
    return `Leaving out ${mover.test} (${percent(mover.share)} of the whole) moves ${label} most, from ${fixed(value)} to ${fixed(mover.without)}`;
  }

  // The claim names the runs by their labels, as Verdicts does (#6402).
  static #pairClaim(
    [{ label, difference, mover }]: readonly [PairRow, ...PairRow[]],
    {
      baseline,
      change,
    }: { readonly baseline: string; readonly change: string },
  ): string {
    const over = `difference of ${change} over ${baseline} on ${label}`;
    if (Number.isNaN(difference))
      return `The ${over} has no value, so no test can be left out`;
    if (mover === undefined)
      return `The ${over} has one test with a whole in both runs, so no test can be left out`;
    if (signed(mover.without) === signed(difference))
      return `No test moves the ${over} when it is left out: it stays ${signed(difference)}`;
    return `Leaving out ${mover.test} (${percent(mover.share)} of the whole) moves the ${over} most, from ${signed(difference)} to ${signed(mover.without)}`;
  }
}
