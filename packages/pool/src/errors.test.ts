import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import * as ownErrors from './errors.ts';
import {
  DeprecatedRevisionError,
  DisposedError,
  JobCancelledError,
  JobFailedError,
  JobNotFoundError,
  PoolWarning,
  WorkerUnavailableError,
} from './index.ts';
import * as ownWarnings from './pool-warning.ts';

// A module that Node loads again under another URL is a second module record,
// with classes of its own: the second copy of the package that a host loads
// when it links another package which brings its own copy.
async function secondCopy<T extends object>(file: string, own: T): Promise<T> {
  const copy: unknown = await import(
    new URL(`${file}?copy`, import.meta.url).href
  );
  if (!isCopy(copy, own)) throw new TypeError(`Not a copy of ${file}`);
  return copy;
}

/** Whether `copy` has each export of `own`, of the same type. */
function isCopy<T extends object>(copy: unknown, own: T): copy is T {
  return (
    typeof copy === 'object' &&
    copy !== null &&
    Object.keys(own).every(
      (name) =>
        typeof Reflect.get(copy, name) === typeof Reflect.get(own, name),
    )
  );
}

const errors = await secondCopy('./errors.ts', ownErrors);
const warnings = await secondCopy('./pool-warning.ts', ownWarnings);

void test.each(
  [
    {
      first: DeprecatedRevisionError,
      second: errors.DeprecatedRevisionError,
      error: new errors.DeprecatedRevisionError({
        kind: 'resize',
        revision: 1,
        newest: 2,
      }),
    },
    {
      first: DisposedError,
      second: errors.DisposedError,
      error: new errors.DisposedError(),
    },
    {
      first: JobCancelledError,
      second: errors.JobCancelledError,
      error: new errors.JobCancelledError('job-1'),
    },
    {
      first: JobFailedError,
      second: errors.JobFailedError,
      error: new errors.JobFailedError('job-1', {
        name: 'Error',
        message: 'boom',
      }),
    },
    {
      first: JobNotFoundError,
      second: errors.JobNotFoundError,
      error: new errors.JobNotFoundError('job-1'),
    },
    {
      first: WorkerUnavailableError,
      second: errors.WorkerUnavailableError,
      error: new errors.WorkerUnavailableError('Vision is at capacity'),
    },
    {
      first: PoolWarning,
      second: warnings.PoolWarning,
      error: new warnings.PoolWarning(new Error('boom'), {
        code: 'ZUKHRUF_POOL_QUEUE_ERROR',
        queue: 'resize',
      }),
    },
  ],
  ({ first, second, error }) =>
    test(`a ${first.name} that a second copy of the package throws is an instance of the ${first.name} of the first copy`, () => {
      assert.notEqual(second, first);
      assert.ok(error instanceof first);
    }),
);

const poolErrors = [
  new DeprecatedRevisionError({ kind: 'resize', revision: 1, newest: 2 }),
  new DisposedError(),
  new JobCancelledError('job-1'),
  new JobFailedError('job-1', { name: 'Error', message: 'boom' }),
  new JobNotFoundError('job-1'),
  new WorkerUnavailableError('Vision is at capacity'),
  new PoolWarning(new Error('boom'), {
    code: 'ZUKHRUF_POOL_QUEUE_ERROR',
    queue: 'resize',
  }),
];

void test.each(poolErrors, (error) =>
  test(`a plain Error with the name, the message and the fields of a ${error.name} is not an instance of it`, () => {
    const lookalike = Object.assign(new Error(error.message), error);

    assert.equal(lookalike.name, error.name);
    assert.equal(lookalike instanceof error.constructor, false);
  }),
);

void test.each(poolErrors, (error) =>
  test(`an error of another version whose prototype carries the key @zukhruf/pool/${error.name} is an instance of the ${error.name} of this copy`, () => {
    class OtherVersion extends Error {}
    Object.defineProperty(
      OtherVersion.prototype,
      Symbol.for(`@zukhruf/pool/${error.name}`),
      { value: true },
    );

    assert.equal(error.name, error.constructor.name);
    assert.ok(new OtherVersion() instanceof error.constructor);
  }),
);

void test.each(poolErrors, (error) =>
  test(`a ${error.name} is an instance of no other error class of the pool`, () => {
    const others = poolErrors
      .map(({ constructor }) => constructor)
      .filter((errorClass) => errorClass !== error.constructor);

    assert.equal(others.length, poolErrors.length - 1);
    assert.deepEqual(
      others.filter((errorClass) => error instanceof errorClass),
      [],
    );
  }),
);

test('an error of a subclass of a pool error is an instance of both, and an error of the pool class is not an instance of the subclass', () => {
  class HostError extends DeprecatedRevisionError {}
  const options = { kind: 'resize', revision: 1, newest: 2 };

  const fromSubclass = new HostError(options);
  const fromPool = new DeprecatedRevisionError(options);

  assert.ok(fromSubclass instanceof HostError);
  assert.ok(fromSubclass instanceof DeprecatedRevisionError);
  assert.equal(fromPool instanceof HostError, false);
});

const thrownValues: readonly unknown[] = [undefined, null, 'DisposedError', 42];

void test.each(thrownValues, (thrown) =>
  test(`a thrown ${String(thrown)} is no instance of a pool error class, and the check does not throw`, () => {
    assert.equal(thrown instanceof DisposedError, false);
  }),
);
