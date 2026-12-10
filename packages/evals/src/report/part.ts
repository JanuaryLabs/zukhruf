import type { BootstrapInterval } from '@zukhruf/statistics';

import {
  type Bootstrap,
  type Ends,
  RunLog,
  type Sample,
  type Weighted,
} from '../index.ts';
import type { Score, Slice } from './summary.ts';

// The value and the interval of one score on some samples; a score with no
// value there has no interval, and the interval says how many resamples it
// comes from.
export type Numbers = {
  readonly value: number;
  readonly ends: Ends;
  readonly interval: BootstrapInterval | undefined;
};

const none: Numbers = {
  value: Number.NaN,
  ends: { low: Number.NaN, high: Number.NaN },
  interval: undefined,
};

// A score on some samples of a log, such as the samples of one key of a slice:
// Experiment#total and Bootstrap.interval on a RunLog of those samples with the
// facts of the log, so that the interval belongs to the value beside it (report
// ADR 0004). Summary, Slices and ValidityGap read a score on a part of a run
// through it. A score that no sample gives (Experiment#total throws for it) and
// a score with no whole (Ratio.value gives 0 there, as SOB's ratio() does, and
// a page would read that 0 as a score, report ADR 0002) have no value, and the
// bootstrap is not called for them: its generator keeps its state between
// calls, so an extra call would shift every later interval. A score with a
// value has no interval when no resample has a whole (#6267).
export function measure<Answer, C extends Weighted>(
  log: RunLog<Answer, C>,
  samples: readonly Sample<Answer, C>[],
  name: string,
  bootstrap: Bootstrap,
): Numbers {
  if (!samples.some(({ scorecard }) => scorecard.ratios.has(name))) return none;
  const experiment = new RunLog(log.info, samples).experiment();
  const total = experiment.total(name);
  const value = total.ratio.quotient;
  if (value === undefined) return none;
  const interval = bootstrap.interval(experiment, name);
  return {
    value,
    ends: {
      low: interval?.low ?? Number.NaN,
      high: interval?.high ?? Number.NaN,
    },
    interval,
  };
}

// The row of a score's bar on a slice, as Summary, Trend and Influence read
// it (#6413): the slice that the bar names, the label of its row, such as
// "values_precision · page = offers", and whether a sample has the bar's key.
// A bar on no slice reads the whole run and has none. A bar on a slice that
// the caller did not pass is a RangeError.
export function barSlice<Answer, C extends Weighted>(
  score: Score,
  slices: readonly Slice<Answer, C>[],
):
  | {
      readonly label: string;
      readonly keeps: (sample: Sample<Answer, C>) => boolean;
    }
  | undefined {
  const on = score.bar?.slice;
  if (on === undefined) return undefined;
  const [sliceName, key] = on;
  const slice = slices.find(({ name }) => name === sliceName);
  if (slice === undefined)
    throw new RangeError(
      `The bar of ${score.name} reads the slice "${sliceName}", and the slices are: ${slices.map(({ name }) => name).join(', ')}`,
    );
  return {
    label: `${score.name} · ${sliceName} = ${key}`,
    keeps: (sample) => slice.key(sample) === key,
  };
}
