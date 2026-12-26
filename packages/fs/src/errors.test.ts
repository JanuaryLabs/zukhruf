import assert from 'node:assert/strict';

import { report } from '@zukhruf/errors';
import { test } from '@zukhruf/parameterized-test';

import * as own from './file-not-found-error.ts';
import {
  FileNotFoundError,
  NetworkDirectoryError,
  UnexpectedEndOfFileError,
} from './index.ts';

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
    new FileNotFoundError('file', 'corpus.jsonl', '/data', {
      cause: new Error('ENOENT'),
    }),
    new NetworkDirectoryError('/mnt/share', 'NFS'),
    new UnexpectedEndOfFileError('corpus/test.parquet', {
      start: 4,
      end: 1200,
      available: 96,
    }),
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

void test('report reads the mark of a FileNotFoundError that a second copy of the package throws', async () => {
  // A module that Node loads again under another URL has classes of its own.
  const copy: unknown = await import(
    new URL('./file-not-found-error.ts?copy', import.meta.url).href
  );
  assertCopy(copy, own);
  const error = new copy.FileNotFoundError('file', 'corpus.jsonl', '/data', {
    cause: new Error('ENOENT'),
  });

  const reported = report(error);

  assert.notEqual(copy.FileNotFoundError, FileNotFoundError);
  assert.ok(error instanceof FileNotFoundError);
  assert.deepEqual(reported, { kind: 'operational', message: error.message });
});
