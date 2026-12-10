import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';
import { Postgres, postgresPool } from '@zukhruf/testing/postgres';

import { quoteIdentifier } from './index.ts';

void test.each(
  [
    { name: 'a"b', quoted: '"a""b"' },
    { name: '""', quoted: '""""""' },
    { name: 'checkpoints', quoted: '"checkpoints"' },
    { name: 'a'.repeat(63), quoted: `"${'a'.repeat(63)}"` },
    { name: `a${'é'.repeat(31)}`, quoted: `"a${'é'.repeat(31)}"` },
  ],
  ({ name, quoted }) =>
    test(`quoteIdentifier doubles each " of a name of ${name.length} characters and ${Buffer.byteLength(name)} bytes`, () => {
      // Act
      const result = quoteIdentifier(name);

      // Assert
      assert.equal(result, quoted);
    }),
);

void test.each(
  [
    { case: '64 ASCII characters', name: 'a'.repeat(64) },
    { case: '63 characters, one of them 2 bytes', name: `${'a'.repeat(62)}é` },
  ],
  ({ case: name, ...input }) =>
    test(`quoteIdentifier refuses a name over 63 bytes: ${name}`, () => {
      // Act and assert
      assert.throws(() => quoteIdentifier(input.name), RangeError);
    }),
);

test('a quoted name of 63 bytes with a " is the name of the table that Postgres makes', async () => {
  // Arrange
  await using database = await new Postgres({
    environment: process.env,
  }).database();
  await using owned = postgresPool({
    host: database.host,
    port: database.port,
    user: database.user,
    password: database.password,
    database: database.database,
    max: 1,
  });
  const name = `a"b${'é'.repeat(30)}`;

  // Act
  await owned.pool.query(`CREATE TABLE ${quoteIdentifier(name)} (id int)`);

  // Assert
  const { rows } = await owned.pool.query<{ relname: string }>(
    `SELECT relname FROM pg_catalog.pg_class WHERE relkind = 'r' AND relnamespace = 'public'::regnamespace`,
  );
  assert.deepEqual(
    rows.map((row) => row.relname),
    [name],
  );
});
