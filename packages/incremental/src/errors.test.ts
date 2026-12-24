import assert from 'node:assert/strict';

import { report } from '@zukhruf/errors';
import { test } from '@zukhruf/parameterized-test';

import {
  InvalidPipelineError,
  LockFileError,
  MissingOutputError,
  PipelineBusyError,
  StageFailedError,
  UnknownTargetError,
} from './index.ts';
import * as own from './pipeline-busy-error.ts';

/** `module` is a second evaluation of `original`, so it exports the same names. */
function assertCopy<T extends object>(
  module: unknown,
  original: T,
): asserts module is T {
  if (typeof module !== 'object' || module === null)
    throw new Error('the import gave no module');
  assert.deepEqual(Object.keys(module), Object.keys(original));
}

void test.each(
  [
    new LockFileError('pipeline.lock', 'is not JSON'),
    new PipelineBusyError('pipeline.lock.lock'),
  ],
  (error) =>
    test(`report gives the message of a ${error.name}, as a person can fix it`, () => {
      const reported = report(error);

      assert.deepEqual(reported, {
        kind: 'operational',
        message: error.message,
      });
    }),
);

void test.each(
  [
    new StageFailedError('rank', { cause: new Error('boom') }),
    new MissingOutputError('runs/rank.json'),
    new InvalidPipelineError(['two stages are named "rank"']),
    new UnknownTargetError('rnak', ['rank'], 'declared'),
  ],
  (error) =>
    test(`report finds a ${error.name} unexpected`, () => {
      const reported = report(error);

      assert.equal(reported.kind, 'unexpected');
    }),
);

void test('the cause of a StageFailedError decides: for a cause that a person can fix, report joins the two messages', () => {
  const cause = new PipelineBusyError('inner.lock.lock');

  const reported = report(new StageFailedError('rank', { cause }));

  assert.deepEqual(reported, {
    kind: 'operational',
    message: `The stage "rank" failed: ${cause.message}`,
  });
});

void test('report reads the mark of a PipelineBusyError that a second copy of the package throws', async () => {
  // A module that Node loads again under another URL has classes of its own.
  const copy: unknown = await import(
    new URL('./pipeline-busy-error.ts?copy', import.meta.url).href
  );
  assertCopy(copy, own);
  const error = new copy.PipelineBusyError('pipeline.lock.lock');

  const reported = report(error);

  assert.notEqual(copy.PipelineBusyError, PipelineBusyError);
  assert.ok(error instanceof PipelineBusyError);
  assert.deepEqual(reported, { kind: 'operational', message: error.message });
});
