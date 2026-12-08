import {
  type ModelCall,
  type Primitive,
  type RunLog,
  type Section,
  Table,
  type Weighted,
} from '../index.ts';
import { plain } from './data-tables.ts';

const { format: count } = new Intl.NumberFormat('en');
const { format: dollars } = new Intl.NumberFormat('en', {
  style: 'currency',
  currency: 'USD',
  minimumFractionDigits: 2,
  maximumFractionDigits: 4,
});

const sum = (values: readonly number[]) =>
  values.reduce((total, value) => total + value, 0);

// A cell of a column of calls, where values holds what each call knows: the
// sum when every call knows its value, "—" when none does, and the sum with
// the calls it covers when only some do, so an unknown value never reads as
// zero (report ADR 0002).
const cell = (
  values: readonly (number | undefined)[],
  format: (value: number) => string,
) => {
  const known = values.filter((value) => value !== undefined);
  if (known.length === values.length) return format(sum(known));
  if (known.length === 0) return '—';
  return `${format(sum(known))} (${count(known.length)} of ${count(values.length)} calls)`;
};

const tokens = (
  calls: readonly ModelCall[],
  key: 'input' | 'output' | 'cachedInput',
) =>
  cell(
    calls.map(({ usage }) => usage?.[key]),
    count,
  );

const cost = (calls: readonly ModelCall[]) =>
  cell(
    calls.map(({ usage }) => usage?.cost),
    dollars,
  );

// What a run cost (Braintrust's Tokens and Cost metrics, Inspect AI's
// model_usage). A replayed answer keeps the usage of the model call that
// first gave it, so the answers' column sums the usage of every sample, and
// the new calls' column, what the run spent, sums the samples that were not
// replayed (ADR 0007, point 5). The claim says no more than the numbers
// (report ADR 0002).
export class Cost<Answer, C extends Weighted> implements Section {
  readonly id = 'cost';
  readonly claim: string;
  readonly primitives: readonly Primitive[];

  constructor(log: RunLog<Answer, C, { readonly call: ModelCall }>) {
    const answers = log.samples.map(({ call }) => call);
    if (answers.length === 0)
      throw new RangeError('A Cost section needs a sample to show');
    const calls = answers.filter((call) => !call.replayed);
    this.claim = Cost.#claim(
      answers.length,
      calls.length,
      calls.flatMap(({ usage }) => usage?.cost ?? []),
    );
    this.primitives = [
      new Table(
        ['', 'answers', 'new calls'],
        [
          ['samples', count(answers.length), count(calls.length)],
          ['input tokens', tokens(answers, 'input'), tokens(calls, 'input')],
          ['output tokens', tokens(answers, 'output'), tokens(calls, 'output')],
          [
            'cached input tokens',
            tokens(answers, 'cachedInput'),
            tokens(calls, 'cachedInput'),
          ],
          ['cost', cost(answers), cost(calls)],
        ].map((row) => row.map(plain)),
      ),
    ];
  }

  static #claim(
    answers: number,
    calls: number,
    priced: readonly number[],
  ): string {
    if (calls === 0)
      return answers === 1
        ? 'The one answer was replayed, so the run spent nothing'
        : `All ${answers} answers were replayed, so the run spent nothing`;
    const counted = `${calls} of ${answers} ${answers === 1 ? 'answer' : 'answers'} ${calls === 1 ? 'was a new call' : 'were new calls'}`;
    // Usage#cost is undefined when the runner does not know the price of a
    // call (run-log.ts); the claim names the sum only over the calls whose
    // price it knows, and says how many those are.
    if (priced.length === 0)
      return `${counted}, at a price that the run does not know`;
    const spent = `${counted}, which spent ${dollars(sum(priced))}`;
    return priced.length === calls
      ? spent
      : `${spent} on the ${priced.length} of ${calls} new calls with a known price`;
  }
}
