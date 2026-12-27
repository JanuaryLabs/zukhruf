import assert from 'node:assert/strict';

import { report } from '@zukhruf/errors';
import { test } from '@zukhruf/parameterized-test';

import {
  JsonDecision,
  JsonLinesRun,
  JsonVerdicts,
  RefusedDataError,
  TrecRes,
  TrecRun,
} from './index.ts';

const jsonLinesRun = new JsonLinesRun({
  query: 'query',
  documents: 'top',
  document: 'id',
  score: 'score',
});

void test.each(
  [
    {
      name: 'trecRun',
      parse: () => new TrecRun().parse('q1 Q0 d1\n', { name: 'r' }),
      message: /^line 1: a line of a TREC run has 6 fields or more/,
    },
    {
      name: 'jsonLinesRun',
      parse: () => jsonLinesRun.parse('q1 Q0 d1\n', { name: 'r' }),
      message: /^line 1: not JSON: /,
    },
    {
      name: 'trecRes',
      parse: () => new TrecRes().parse('MRR q1\n'),
      message: /^line 1: a line of trec_eval -q scores has 3 fields/,
    },
    {
      name: 'jsonVerdicts',
      parse: () => new JsonVerdicts().parse('[]'),
      message: /^\$ is an object, not \[\]$/,
    },
    {
      name: 'jsonDecision',
      parse: () => new JsonDecision().parse('[]'),
      message: /^\$ is an object, not \[\]$/,
    },
  ],
  ({ name, parse, message }) =>
    test(`${name}.parse refuses a bad file with a RefusedDataError, which report calls operational`, () => {
      assert.throws(parse, (error: unknown) => {
        assert.ok(error instanceof RefusedDataError);
        assert.match(error.message, message);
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
    {
      name: 'jsonDecision',
      format: new JsonDecision(),
    },
  ],
  ({ name, format }) =>
    test(`${name}.parse refuses text that is not JSON with the message of its SyntaxError, which is the cause`, () => {
      assert.throws(
        () => format.parse('{"a": '),
        (error: unknown) => {
          assert.ok(error instanceof RefusedDataError);
          assert.ok(error.cause instanceof SyntaxError);
          assert.equal(error.message, `not JSON: ${error.cause.message}`);
          return true;
        },
      );
    }),
);
