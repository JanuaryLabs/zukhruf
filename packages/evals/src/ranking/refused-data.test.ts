import assert from 'node:assert/strict';

import { report } from '@zukhruf/errors';
import { test } from '@zukhruf/parameterized-test';

import { JsonDecision, JsonVerdicts, RefusedDataError } from './index.ts';

void test.each(
  [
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
