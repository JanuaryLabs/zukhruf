import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import { quoteIdentifier } from './index.ts';

void test.each(
  [
    { name: 'a]b', quoted: '[a]]b]' },
    { name: ']]', quoted: '[]]]]]' },
    { name: 'checkpoints', quoted: '[checkpoints]' },
    { name: 'a'.repeat(128), quoted: `[${'a'.repeat(128)}]` },
  ],
  ({ name, quoted }) =>
    test(`quoteIdentifier doubles each ] of a ${name.length}-character name`, () => {
      // Act
      const result = quoteIdentifier(name);

      // Assert
      assert.equal(result, quoted);
    }),
);

test('quoteIdentifier refuses a name over 128 characters', () => {
  // Act and assert
  assert.throws(() => quoteIdentifier('a'.repeat(129)), RangeError);
});
