import { Linear } from '@zukhruf/statistics';

import {
  type Call,
  type Primitive,
  type RunLog,
  type Section,
  Table,
  type Weighted,
  count,
} from '../index.ts';
import { duration, plain } from './data-tables.ts';

const linear = new Linear();

// The latency of a run's new calls at the median, the 95th and the 99th
// percentile, in milliseconds.
type Percentiles = {
  readonly p50: number;
  readonly p95: number;
  readonly p99: number;
};

// What a row of the table shows of one run: its label, its answers, its new
// calls, and their latency when it has a new call.
type Row = {
  readonly label: string;
  readonly answers: number;
  readonly calls: number;
  readonly latency: Percentiles | undefined;
};

// The row of one run: a percentile of its new calls by numpy.percentile's
// linear method; a run of no sample is a RangeError.
const measure = <Answer, C extends Weighted>(
  log: RunLog<Answer, C, { readonly call: Call }>,
): Row => {
  const answers = log.samples.length;
  if (answers === 0)
    throw new RangeError('A Latency section needs a sample of each run');
  const latencies = log.samples
    .flatMap(({ call }) => (call.replayed ? [] : [call.latencyMs]))
    .toSorted((a, b) => a - b);
  return {
    label: log.info.label,
    answers,
    calls: latencies.length,
    latency:
      latencies.length === 0
        ? undefined
        : {
            p50: linear.of(latencies, 0.5),
            p95: linear.of(latencies, 0.95),
            p99: linear.of(latencies, 0.99),
          },
  };
};

// The times of many runs as the span from the least to the most, or one time
// when they read the same, as Build writes its span.
const span = (times: readonly number[]): string => {
  const least = duration(Math.min(...times));
  const most = duration(Math.max(...times));
  return least === most ? least : `${least} to ${most}`;
};

// The claim of one run: its new calls, and its three percentiles.
const oneRunClaim = ({ answers, calls, latency }: Row): string => {
  if (latency === undefined)
    return answers === 1
      ? 'The one answer was replayed, so the latency cannot be read'
      : `All ${count(answers)} answers were replayed, so the latency cannot be read`;
  return `${count(calls)} of ${count(answers)} ${answers === 1 ? 'answer' : 'answers'} ${calls === 1 ? 'was a new call' : 'were new calls'}; an answer took ${duration(latency.p50)} at the median, ${duration(latency.p95)} at the 95th percentile and ${duration(latency.p99)} at the 99th`;
};

// The claim of one run, or of many: the span of their medians and of their
// 99th percentiles, and how many runs were replayed in full.
const sectionClaim = (rows: readonly Row[]): string => {
  const [first] = rows;
  if (rows.length === 1 && first !== undefined) return oneRunClaim(first);
  const read = rows.flatMap(({ latency }) =>
    latency === undefined ? [] : [latency],
  );
  if (read.length === 0)
    return `All ${count(rows.length)} runs were replayed in full, so the latency cannot be read`;
  const took = `An answer took ${span(read.map(({ p50 }) => p50))} at the median and ${span(read.map(({ p99 }) => p99))} at the 99th percentile`;
  if (read.length === rows.length)
    return `${took} across all ${count(rows.length)} runs`;
  const replayed = rows.length - read.length;
  return `${took} across ${count(read.length)} of ${count(rows.length)} runs; ${count(replayed)} ${replayed === 1 ? 'was replayed in full, so its latency cannot be read' : 'were replayed in full, so their latency cannot be read'}`;
};

// How long an answer took in each run (Braintrust's Duration metric, Phoenix),
// at p50, p95 and p99, the percentiles that VectorDBBench and ann-benchmarks
// show for each run (ADR 0017). A percentile is numpy.percentile's default,
// the linear method (Hyndman and Fan's type 7), from Linear of
// @zukhruf/statistics. It reads any call, a model call included, and only the
// new ones: the latency of a replay is the time of a cache read, not of the
// system, so a replayed call has none (core ADR 0012). A run shows by its
// label, in the order the caller gives, as Build shows it. The claim says no
// more than the numbers (report ADR 0002).
export class Latency<Answer, C extends Weighted> implements Section {
  readonly id = 'latency';
  readonly claim: string;
  readonly primitives: readonly Primitive[];

  constructor(
    // One run or more: a section of no run has nothing to show.
    logs: readonly [
      RunLog<Answer, C, { readonly call: Call }>,
      ...RunLog<Answer, C, { readonly call: Call }>[],
    ],
  ) {
    const rows = logs.map(measure);
    this.claim = sectionClaim(rows);
    this.primitives = [
      new Table(
        [
          'run',
          'answers',
          'new calls',
          'latency p50',
          'latency p95',
          'latency p99',
        ],
        rows.map(({ label, answers, calls, latency }) =>
          [
            label,
            count(answers),
            count(calls),
            latency === undefined ? '—' : duration(latency.p50),
            latency === undefined ? '—' : duration(latency.p95),
            latency === undefined ? '—' : duration(latency.p99),
          ].map(plain),
        ),
      ),
    ];
  }
}
