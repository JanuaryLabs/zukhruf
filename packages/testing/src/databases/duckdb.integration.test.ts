import assert from 'node:assert/strict';
import { test } from 'node:test';

import { DuckDB } from './duckdb.ts';

test('DuckDB scope failure surfaces the failure and leaves a handle that refuses use', async () => {
  const database = await new DuckDB().database();
  const failure = new Error('intentional test failure');

  const failingScope = async () => {
    await using scoped = database;
    await scoped.connection.run('CREATE TABLE records (value INTEGER)');
    throw failure;
  };
  await assert.rejects(failingScope, failure);

  await assert.rejects(
    database.connection.run('SELECT 1'),
    /connection disconnected/,
  );
  await database.cleanup();
});
