import { Linear } from '@zukhruf/statistics';

import {
  type Call,
  type Primitive,
  type RunLog,
  type Section,
  Table,
  type Weighted,
} from '../index.ts';
import { plain } from './data-tables.ts';

const { format: count } = new Intl.NumberFormat('en');
const seconds = (ms: number) => `${(ms / 1000).toFixed(2)} s`;

const linear = new Linear();

// How long an answer took (Braintrust's Duration metric, Phoenix, micro1's
// p50 and p90). It reads any call, a model call included, and only the new
// ones: the latency of a replay is the time of a cache read, not of the
// system, so a replayed call has none (core ADR 0012). The claim says no more
// than the numbers (report ADR 0002).
export class Latency<Answer, C extends Weighted> implements Section {
  readonly id = 'latency';
  readonly claim: string;
  readonly primitives: readonly Primitive[];

  constructor(log: RunLog<Answer, C, { readonly call: Call }>) {
    const answers = log.samples.length;
    if (answers === 0)
      throw new RangeError('A Latency section needs a sample to show');
    const latencies = log.samples
      .flatMap(({ call }) => (call.replayed ? [] : [call.latencyMs]))
      .toSorted((a, b) => a - b);
    const latency =
      latencies.length === 0
        ? undefined
        : {
            p50: seconds(linear.of(latencies, 0.5)),
            p90: seconds(linear.of(latencies, 0.9)),
          };
    this.claim = Latency.#claim(answers, latencies.length, latency);
    this.primitives = [
      new Table(
        ['answers', 'new calls', 'latency p50', 'latency p90'],
        [
          [
            count(answers),
            count(latencies.length),
            latency?.p50 ?? '—',
            latency?.p90 ?? '—',
          ].map(plain),
        ],
      ),
    ];
  }

  static #claim(
    answers: number,
    calls: number,
    latency: { readonly p50: string; readonly p90: string } | undefined,
  ): string {
    if (latency === undefined)
      return answers === 1
        ? 'The one answer was replayed, so the latency cannot be read'
        : `All ${answers} answers were replayed, so the latency cannot be read`;
    return `${calls} of ${answers} ${answers === 1 ? 'answer' : 'answers'} ${calls === 1 ? 'was a new call' : 'were new calls'}; an answer took ${latency.p50} at the median and ${latency.p90} at the 90th percentile`;
  }
}
