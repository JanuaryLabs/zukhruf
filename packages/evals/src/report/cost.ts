import {
  type Call,
  type Calls,
  type ModelCall,
  type Primitive,
  type RunLog,
  type Section,
  Table,
  type Weighted,
  count,
} from '../index.ts';
import { plain } from './data-tables.ts';

const usd = new Intl.NumberFormat('en', {
  style: 'currency',
  currency: 'USD',
  minimumFractionDigits: 2,
  maximumFractionDigits: 4,
});
const dollars = (value: number): string => usd.format(value);

const sum = (values: readonly number[]) =>
  values.reduce((total, value) => total + value, 0);

// The values of the calls that know theirs.
const known = (values: readonly (number | undefined)[]) =>
  values.filter((value) => value !== undefined);

// A cell of a column of calls, where values holds what each call knows: the
// sum when every call knows its value, "—" when none does, and the sum with
// the calls it covers when only some do, so an unknown value never reads as
// zero (report ADR 0002).
const cell = (
  values: readonly (number | undefined)[],
  format: (value: number) => string,
) => {
  const read = known(values);
  if (read.length === values.length) return format(sum(read));
  if (read.length === 0) return '—';
  return `${format(sum(read))} (${count(read.length)} of ${count(values.length)} calls)`;
};

const tokens = (
  calls: readonly ModelCall[],
  key: 'input' | 'output' | 'cachedInput',
) =>
  cell(
    calls.map(({ usage }) => usage?.[key]),
    count,
  );

const prices = (calls: readonly ModelCall[]) =>
  calls.map(({ usage }) => usage?.cost);

// What a row of the table shows of one run: its label, its answers, every
// model call of its samples, and the calls that were not replayed.
type Row = {
  readonly label: string;
  readonly answers: number;
  readonly calls: readonly ModelCall[];
  readonly fresh: readonly ModelCall[];
};

// The row of one run; a run of no sample is a RangeError.
const measure = <Answer, C extends Weighted>(
  log: RunLog<Answer, C, Calls<Call>>,
): Row => {
  const answers = log.samples.length;
  if (answers === 0)
    throw new RangeError('A Cost section needs a sample of each run');
  const calls = log.samples.flatMap(({ calls }) => calls);
  return {
    label: log.info.label,
    answers,
    calls,
    fresh: calls.filter(({ replayed }) => !replayed),
  };
};

// The claim of one run, or of many: their new model calls of all their model
// calls, and what the new ones spent, summed over the calls whose price the
// runs know.
const sectionClaim = (rows: readonly Row[]): string => {
  const one = rows.length === 1;
  const calls = rows.flatMap(({ calls }) => calls);
  const fresh = rows.flatMap(({ fresh }) => fresh);
  if (calls.length === 0)
    return one
      ? 'The run made no model call, so it spent nothing'
      : `The ${count(rows.length)} runs made no model call, so they spent nothing`;
  const runs = one ? 'the run' : `the ${count(rows.length)} runs`;
  if (fresh.length === 0)
    return calls.length === 1
      ? `The one model call was replayed, so ${runs} spent nothing`
      : `All ${count(calls.length)} model calls were replayed, so ${runs} spent nothing`;
  const counted = `${count(fresh.length)} of ${count(calls.length)} ${calls.length === 1 ? 'model call' : 'model calls'} ${fresh.length === 1 ? 'was new' : 'were new'}${one ? '' : ` across ${runs}`}`;
  // Usage#cost is undefined when the runner does not know the price of a
  // call (run-log.ts); the claim names the sum only over the calls whose
  // price it knows, and says how many those are.
  const priced = known(prices(fresh));
  if (priced.length === 0)
    return `${counted}, at a price that ${one ? 'the run does' : 'the runs do'} not know`;
  const spent = `${counted}, which spent ${dollars(sum(priced))}`;
  return priced.length === fresh.length
    ? spent
    : `${spent} on the ${count(priced.length)} of ${count(fresh.length)} new calls with a known price`;
};

// What each run's model calls cost (Braintrust's Tokens and Cost metrics,
// Inspect AI's model_usage), one row per run, as Latency shows its runs (ADR
// 0017, ADR 0018). A replayed call keeps the usage of the model call that
// first made it, so the token and cost columns sum every model call of the
// run, what its answers cost, and the spent column, what the run spent, sums
// the calls that were not replayed (ADR 0007, point 5). A run shows by its
// label, in the order the caller gives. The claim says no more than the
// numbers (report ADR 0002).
export class Cost<Answer, C extends Weighted> implements Section {
  readonly id = 'cost';
  readonly claim: string;
  readonly primitives: readonly Primitive[];

  constructor(
    // One run or more: a section of no run has nothing to show.
    logs: readonly [
      RunLog<Answer, C, Calls<Call>>,
      ...RunLog<Answer, C, Calls<Call>>[],
    ],
  ) {
    const rows = logs.map(measure);
    this.claim = sectionClaim(rows);
    this.primitives = [
      new Table(
        [
          'run',
          'answers',
          'model calls',
          'new calls',
          'input tokens',
          'output tokens',
          'cached input tokens',
          'cost',
          'spent',
        ],
        rows.map(({ label, answers, calls, fresh }) =>
          [
            label,
            count(answers),
            count(calls.length),
            count(fresh.length),
            tokens(calls, 'input'),
            tokens(calls, 'output'),
            tokens(calls, 'cachedInput'),
            cell(prices(calls), dollars),
            cell(prices(fresh), dollars),
          ].map(plain),
        ),
      ),
    ];
  }
}
