import assert from 'node:assert/strict';

import { test } from '@testrig/parameterized';

import { report } from '@zukhruf/errors';

import {
  BeirQrels,
  ContradictoryResultError,
  EmptyQrelsError,
  FieldCountError,
  JsonDecision,
  JsonQrels,
  JsonVerdicts,
  MissingRunNameError,
  NotJsonError,
  OtherRunError,
  OutdatedFileError,
  QuotedFieldError,
  RefusedDataError,
  RefusedValueError,
  RepeatedEntryError,
  TrecQrels,
  TrecRes,
  TrecRun,
  parseRow,
} from './index.ts';

const INTERVAL = { method: 'bca', level: 0.95, quantile: 'linear' };

/** A verdicts file as far as `parse` reads it before it refuses the interval or the coverage. */
const verdicts = ({
  interval,
  unjudged,
}: {
  readonly interval: object;
  readonly unjudged: object;
}) =>
  JSON.stringify({
    comparison: 'c',
    evaluation: 'e',
    design: {
      kind: 'all-pairs',
      systems: ['bm25', 'dense'],
      measures: ['MRR'],
    },
    test: { resamples: 100, seed: 1, interval },
    coverage: { k: 10, unjudged },
  });

void test.each(
  [
    {
      leaf: RefusedValueError,
      read: () => new JsonDecision().parse('[]'),
    },
    { leaf: NotJsonError, read: () => parseRow('line 1', 'q1') },
    {
      leaf: RepeatedEntryError,
      read: () => new TrecQrels().parse('q1 0 d1 1\nq1 0 d1 2\n'),
    },
    { leaf: FieldCountError, read: () => new TrecQrels().parse('q1 0 d1\n') },
    {
      leaf: QuotedFieldError,
      read: () => new BeirQrels().parse('h\nq1\t"d1"\t1\n'),
    },
    {
      leaf: OtherRunError,
      read: () => new TrecRun().parse('q1 Q0 d1 1 0.5 bm25\n', { name: 'r' }),
    },
    {
      leaf: MissingRunNameError,
      read: () => new TrecRes().parse('MRR q1 0.5\n'),
    },
    { leaf: EmptyQrelsError, read: () => new JsonQrels().parse('{}') },
    {
      leaf: ContradictoryResultError,
      read: () =>
        new JsonVerdicts().parse(
          verdicts({ interval: INTERVAL, unjudged: { bm25: 0 } }),
        ),
    },
    {
      leaf: OutdatedFileError,
      read: () =>
        new JsonVerdicts().parse(
          verdicts({ interval: { method: 'percentile' }, unjudged: {} }),
        ),
    },
  ],
  ({ leaf, read }) =>
    test(`a refusal that is a ${leaf.name} is a RefusedDataError too, and report calls it operational`, () => {
      assert.throws(read, (error: unknown) => {
        assert.ok(error instanceof leaf);
        assert.ok(error instanceof RefusedDataError);
        assert.equal(error.name, leaf.name);
        assert.equal(report(error).kind, 'operational');
        return true;
      });
    }),
);

void test.each(
  [
    {
      name: 'jsonVerdicts',
      format: new JsonVerdicts(),
    },
  ],
  ({ name, format }) =>
    test(`${name}.parse refuses text that is not JSON with a NotJsonError that has the message of its SyntaxError, which is the cause`, () => {
      assert.throws(
        () => format.parse('{"a": '),
        (error: unknown) => {
          assert.ok(error instanceof NotJsonError);
          assert.ok(error.cause instanceof SyntaxError);
          assert.equal(error.message, `not JSON: ${error.cause.message}`);
          return true;
        },
      );
    }),
);
