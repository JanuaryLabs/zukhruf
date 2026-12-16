import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';
import { Sqlite } from '@zukhruf/testing/sqlite';

import { quoteIdentifier } from './index.ts';

void test.each(
  [
    { name: 'a"b', quoted: '"a""b"' },
    { name: '', quoted: '""' },
    { name: '""', quoted: '""""""' },
    { name: 'checkpoints', quoted: '"checkpoints"' },
  ],
  ({ name, quoted }) =>
    test(`quoteIdentifier doubles each " of ${JSON.stringify(name)}`, () => {
      // Act
      const result = quoteIdentifier(name);

      // Assert
      assert.equal(result, quoted);
    }),
);

test('quoteIdentifier refuses a name that holds a NUL', () => {
  // Act and assert
  assert.throws(() => quoteIdentifier('a\0b'), RangeError);
});

void test.each(
  [
    { case: 'the empty name', name: '' },
    { case: 'a "', name: 'a"b' },
    { case: 'a non-ASCII character', name: 'é' },
    { case: 'a ]', name: 'a]b' },
    { case: '5,000 characters', name: 'a'.repeat(5000) },
  ],
  ({ case: name, ...input }) =>
    test(`a quoted name is the name of the table that SQLite makes: ${name}`, async () => {
      // Arrange
      await using owned = await new Sqlite().database();
      const database = owned.connection;

      // Act
      database.exec(`CREATE TABLE ${quoteIdentifier(input.name)} (v)`);

      // Assert
      const rows = database
        .prepare(`SELECT "name" FROM sqlite_schema WHERE "type" = 'table'`)
        .all();
      assert.deepEqual(
        rows.map((row) => row.name),
        [input.name],
      );
    }),
);
