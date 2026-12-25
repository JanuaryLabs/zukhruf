import assert from 'node:assert/strict';

import { report } from '@zukhruf/errors';
import { test } from '@zukhruf/parameterized-test';

import {
  DiskNameError,
  FileIdentityError,
  InvalidPipelineError,
  LinkTextError,
  LockFileError,
  MissingOutputError,
  PipelineBusyError,
  StageFailedError,
  StagesFailedError,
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
    new DiskNameError('/data/caf\ufffd'),
    new LinkTextError('/data/best'),
    new FileIdentityError('/data/runs'),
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

void test('report finds a StagesFailedError operational when the cause of each stage is: the count, then a line for each stage', () => {
  const cause = new PipelineBusyError('inner.lock.lock');

  const one = report(
    new StagesFailedError([new StageFailedError('rank', { cause })]),
  );
  const two = report(
    new StagesFailedError([
      new StageFailedError('rank', { cause }),
      new StageFailedError('score', { cause }),
    ]),
  );

  assert.deepEqual(one, {
    kind: 'operational',
    message: `1 stage failed\nThe stage "rank" failed: ${cause.message}`,
  });
  assert.deepEqual(two, {
    kind: 'operational',
    message: `2 stages failed\nThe stage "rank" failed: ${cause.message}\nThe stage "score" failed: ${cause.message}`,
  });
});

void test('report finds a StagesFailedError unexpected when one stage failed for a bug, and prints the stack of each error', () => {
  const fixable = new PipelineBusyError('inner.lock.lock');
  const bug = new TypeError('x is undefined');
  const ranked = new StageFailedError('rank', { cause: fixable });
  const scored = new StageFailedError('score', { cause: bug });
  const one = new StagesFailedError([scored]);
  const two = new StagesFailedError([ranked, scored]);

  assert.deepEqual(report(one), {
    kind: 'unexpected',
    stack: [one.stack, scored.stack, bug.stack].join('\nCaused by: '),
  });
  assert.deepEqual(report(two), {
    kind: 'unexpected',
    stack: [two, ranked, fixable, scored, bug]
      .map(({ stack }) => stack)
      .join('\nCaused by: '),
  });
});
