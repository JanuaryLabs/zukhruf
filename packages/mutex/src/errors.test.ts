import assert from 'node:assert/strict';

import { describe, test } from '@zukhruf/parameterized-test';

import {
  CoordinatorUnavailableError,
  GrantFailedError,
} from './lock-stores/socket/index.ts';

const errorsOfAKey = [
  {
    name: 'GrantFailedError',
    make: (key: string) =>
      new GrantFailedError(
        key,
        new Error('The token file could not be written.'),
      ),
    says: (quoted: string) => `The lock coordinator could not grant ${quoted}`,
  },
  {
    name: 'CoordinatorUnavailableError',
    make: (key: string) => new CoordinatorUnavailableError(key),
    says: (quoted: string) =>
      `No lock coordinator is reachable to grant ${quoted}.`,
  },
];

void describe('The errors of a coordinator for a key of any size', () => {
  void test.each(errorsOfAKey, ({ name, make, says }) =>
    test(`the message of ${name} quotes a key of 128 characters whole, with no mark`, () => {
      // Arrange
      const key = 'k'.repeat(128);

      // Act
      const error = make(key);

      // Assert
      assert.equal(error.message, says(`"${key}"`));
    }),
  );

  void test.each(errorsOfAKey, ({ name, make, says }) =>
    test(`the message of ${name} keeps the first 128 characters of a key of 129 and marks the cut, and the key property holds all of it`, () => {
      // Arrange
      const key = `${'k'.repeat(128)}z`;

      // Act
      const error = make(key);

      // Assert
      assert.equal(error.message, says(`"${'k'.repeat(128)}"...`));
      assert.equal(error.key, key);
    }),
  );

  void test.each(errorsOfAKey, ({ name, make, says }) =>
    test(`a flat key of 256 MiB (the test takes 512 MiB of memory) gives ${name}, and the process goes on`, () => {
      // Arrange: 'a'.repeat(n) is not flat, and does not meet the V8 abort (zukhruf #10889).
      const key = Buffer.alloc(256 * 1024 * 1024, 97).toString('latin1');

      // Act
      const error = make(key);

      // Assert
      assert.equal(error.message, says(`"${'a'.repeat(128)}"...`));
      assert.equal(error.key.length, key.length);
    }),
  );
});
