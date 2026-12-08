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

const tokens = (
  calls: readonly ModelCall[],
  key: 'input' | 'output' | 'cachedInput',
) => count(calls.reduce((sum, { usage }) => sum + (usage?.[key] ?? 0), 0));

// The sum of the calls with a cost; undefined when none has one.
const cost = (calls: readonly ModelCall[]) => {
  const costs = calls.flatMap(({ usage }) => {
    const value = usage?.cost;
    return value === undefined ? [] : [value];
  });
  return costs.length === 0
    ? undefined
    : dollars(costs.reduce((sum, value) => sum + value, 0));
};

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
    const spend = cost(calls);
    this.claim = Cost.#claim(answers.length, calls.length, spend);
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
          ['cost', cost(answers) ?? '—', spend ?? '—'],
        ].map((row) => row.map(plain)),
      ),
    ];
  }

  static #claim(
    answers: number,
    calls: number,
    spend: string | undefined,
  ): string {
    if (calls === 0)
      return answers === 1
        ? 'The one answer was replayed, so the run spent nothing'
        : `All ${answers} answers were replayed, so the run spent nothing`;
    const counted = `${calls} of ${answers} ${answers === 1 ? 'answer' : 'answers'} ${calls === 1 ? 'was a new call' : 'were new calls'}`;
    // Usage#cost is undefined when the runner does not know the price of a
    // call (run-log.ts); the claim then says that, and names no sum.
    return spend === undefined
      ? `${counted}, at a price that the run does not know`
      : `${counted}, which spent ${spend}`;
  }
}
