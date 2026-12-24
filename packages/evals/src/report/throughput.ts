import {
  type Primitive,
  type RunLog,
  type Section,
  Table,
  type Weighted,
  count,
} from '../index.ts';
import { duration, plain } from './data-tables.ts';

// A part of a run (ADR 0016): the wall time that the run took for all its
// samples, from the first call to the last answer, and the number of calls it
// ran at once (ADR 0017).
export type WallTime = {
  readonly wall: { readonly ms: number; readonly concurrency: number };
};

// Answers per second, to one decimal, such as 1,234.5.
const rates = new Intl.NumberFormat('en', {
  maximumFractionDigits: 1,
});
const rate = (value: number): string => rates.format(value);

// What a row of the table shows of one run.
type Row = {
  readonly label: string;
  readonly answers: number;
  readonly ms: number;
  readonly concurrency: number;
  readonly perSecond: number;
};

// The claim of one run, or of many: the run that gave the most answers per
// second and the run that gave the fewest.
const sectionClaim = (rows: readonly Row[]): string => {
  const [first] = rows;
  if (rows.length === 1 && first !== undefined)
    return `${first.label} gave ${rate(first.perSecond)} answers per second at concurrency ${count(first.concurrency)}`;
  // The first run of the highest rate, and the first of the lowest.
  const most = rows.reduce((best, row) =>
    row.perSecond > best.perSecond ? row : best,
  );
  const fewest = rows.reduce((worst, row) =>
    row.perSecond < worst.perSecond ? row : worst,
  );
  if (rate(most.perSecond) === rate(fewest.perSecond))
    return `All ${count(rows.length)} runs gave ${rate(most.perSecond)} answers per second`;
  return `${most.label} gave the most answers per second, ${rate(most.perSecond)}, and ${fewest.label} the fewest, ${rate(fewest.perSecond)}`;
};

// How many answers each run gave in a second of its wall time (ADR 0017): the
// answers over the wall time, at the concurrency the run names, as
// VectorDBBench's qps, OpenSearch Benchmark's throughput and Qdrant's rps
// divide the queries by the wall time of the search. It reads the wall time
// of the run, not the calls, so a replayed answer counts as the runner served
// it. A run shows by its label, in the order the caller gives. The claim says
// no more than the numbers (report ADR 0002).
export class Throughput<Answer, C extends Weighted> implements Section {
  readonly id = 'throughput';
  readonly claim: string;
  readonly primitives: readonly Primitive[];

  constructor(
    // One run or more: a section of no run has nothing to show.
    logs: readonly [
      RunLog<Answer, C, unknown, WallTime>,
      ...RunLog<Answer, C, unknown, WallTime>[],
    ],
  ) {
    const rows = logs.map((log): Row => {
      const { label, wall } = log.info;
      const answers = log.samples.length;
      if (!(wall.ms > 0))
        throw new RangeError(
          `The wall time of the run ${label} is more than 0 ms`,
        );
      if (!Number.isInteger(wall.concurrency) || wall.concurrency < 1)
        throw new RangeError(
          `The concurrency of the run ${label} is a whole number of 1 or more`,
        );
      return {
        label,
        answers,
        ms: wall.ms,
        concurrency: wall.concurrency,
        perSecond: answers / (wall.ms / 1000),
      };
    });
    this.claim = sectionClaim(rows);
    this.primitives = [
      new Table(
        ['run', 'answers', 'concurrency', 'wall time', 'answers/s'],
        rows.map(({ label, answers, ms, concurrency, perSecond }) =>
          [
            label,
            count(answers),
            count(concurrency),
            duration(ms),
            rate(perSecond),
          ].map(plain),
        ),
      ),
    ];
  }
}
