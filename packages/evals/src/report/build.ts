import {
  type Call,
  type Primitive,
  type RunLog,
  type Section,
  Table,
  type Weighted,
  count,
} from '../index.ts';
import { plain } from './data-tables.ts';

// Copied from latency.ts (strike 2, docs/copied-code.md).
const seconds = (ms: number) => `${(ms / 1000).toFixed(2)} s`;

// What each run did once before its samples, such as embedding the corpus into
// an index: built in this run, with the time it took, or reused from a cache,
// with no time of its own (ADR 0016), as ann-benchmarks keeps build_time per
// run apart from the search. A run shows by its label, in the order the caller
// gives. The claim says no more than the numbers (report ADR 0002).
export class Build<Answer, C extends Weighted> implements Section {
  readonly id = 'build';
  readonly claim: string;
  readonly primitives: readonly Primitive[];

  constructor(
    // One run or more: a section of no run has nothing to show.
    logs: readonly [
      RunLog<Answer, C, unknown, { readonly build: Call }>,
      ...RunLog<Answer, C, unknown, { readonly build: Call }>[],
    ],
  ) {
    const times = logs.flatMap(({ info: { build } }) =>
      build.replayed ? [] : [build.latencyMs],
    );
    this.claim = Build.#claim(logs.length, times);
    this.primitives = [
      new Table(
        ['run', 'build'],
        logs.map(({ info: { label, build } }) =>
          [label, build.replayed ? 'reused' : seconds(build.latencyMs)].map(
            plain,
          ),
        ),
      ),
    ];
  }

  static #claim(
    runs: number,
    // The time of each run that built.
    times: readonly number[],
  ): string {
    if (times.length === 0)
      return runs === 1
        ? 'The one run reused its build'
        : `All ${count(runs)} runs reused their build`;
    const first = seconds(Math.min(...times));
    const last = seconds(Math.max(...times));
    const span = first === last ? first : `${first} to ${last}`;
    if (times.length === runs)
      return runs === 1
        ? `The one run built in ${span}`
        : `All ${count(runs)} runs built, in ${span}`;
    const reused = runs - times.length;
    return `${count(times.length)} of ${count(runs)} runs built, in ${span}; ${count(reused)} reused ${reused === 1 ? 'its' : 'their'} build`;
  }
}
