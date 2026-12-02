import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { test } from 'node:test';

import { DuckDBConnection, DuckDBInstance } from '@duckdb/node-api';

import { DuckDB } from './duckdb.ts';

/** What the native DuckDB calls of one test do: the closes they log, and a connect that replaces the real one. */
interface Native {
  readonly closed: string[];
  readonly connect?: () => Promise<DuckDBConnection>;
}

// The tests of a file run at the same time (@zukhruf/nx ADR 0026), so the
// prototypes are replaced once, here, and each call answers with the Native of
// the onNative scope it runs in; outside one, the real calls run alone.
const natives = new AsyncLocalStorage<Native>();
const real = {
  connect: DuckDBInstance.prototype.connect,
  closeInstance: DuckDBInstance.prototype.closeSync,
  closeConnection: DuckDBConnection.prototype.closeSync,
};
Object.assign(DuckDBInstance.prototype, {
  connect(this: DuckDBInstance) {
    return (natives.getStore()?.connect ?? real.connect).call(this);
  },
  closeSync(this: DuckDBInstance) {
    natives.getStore()?.closed.push('instance');
    real.closeInstance.call(this);
  },
});
Object.assign(DuckDBConnection.prototype, {
  closeSync(this: DuckDBConnection) {
    natives.getStore()?.closed.push('connection');
    real.closeConnection.call(this);
  },
});

/** Runs `scope` on `native`: it answers the DuckDB calls of `scope`, and of each callback and promise started in it. */
function onNative<T>(native: Native, scope: () => T): T {
  return natives.run(native, scope);
}

test('concurrent DuckDB acquisitions isolate data and dispose independently', async () => {
  const duckdb = new DuckDB();
  await using resources = new AsyncDisposableStack();
  const [first, second] = await Promise.all([
    duckdb.database().then((database) => resources.use(database)),
    duckdb.database().then((database) => resources.use(database)),
  ]);
  for (const [database, value] of [
    [first, 1],
    [second, 2],
  ] as const) {
    await database.connection.run('CREATE TABLE isolated (value INTEGER)');
    await database.connection.run('INSERT INTO isolated VALUES ($1)', [value]);
    const rows = await database.connection.runAndReadAll(
      'SELECT * FROM isolated',
    );
    assert.deepEqual(rows.getRowObjectsJson(), [{ value }]);
  }

  const { cleanup } = first;
  await cleanup();
  await cleanup();
  await assert.rejects(
    first.connection.run('SELECT 1'),
    /connection disconnected/,
  );
  const rows = await second.connection.runAndReadAll('SELECT * FROM isolated');
  assert.deepEqual(rows.getRowObjectsJson(), [{ value: 2 }]);

  await using next = await duckdb.database();
  await assert.rejects(
    next.connection.run('SELECT * FROM isolated'),
    /does not exist/,
  );
});

test('DuckDB scope failure closes the native connection before its instance', async () => {
  const native: Native = { closed: [] };
  await onNative(native, async () => {
    const database = await new DuckDB().database();
    const failure = new Error('intentional test failure');
    await assert.rejects(async () => {
      await using scoped = database;
      await scoped.connection.run('CREATE TABLE records (value INTEGER)');
      throw failure;
    }, failure);

    assert.deepEqual(native.closed, ['connection', 'instance']);
    await assert.rejects(
      database.connection.run('SELECT 1'),
      /connection disconnected/,
    );
    await database.cleanup();
    assert.deepEqual(native.closed, ['connection', 'instance']);
  });
});

test('DuckDB connection failure releases the acquired native instance', async () => {
  const failure = new Error('connection failed');
  const native: Native = {
    closed: [],
    connect: async () => {
      throw failure;
    },
  };

  await assert.rejects(
    onNative(native, () => new DuckDB().database()),
    failure,
  );
  assert.equal(
    native.closed.filter((closed) => closed === 'instance').length,
    1,
  );
});
