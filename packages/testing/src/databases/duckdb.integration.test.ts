import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { test } from 'node:test';

import { DuckDBConnection, DuckDBInstance } from '@duckdb/node-api';

import { DuckDB } from './duckdb.ts';

// A real `connect` fails only on a closed instance, and the fixture creates its
// in-memory instance itself with no input from the caller, so no real cause
// reaches it: the connect-failure test alone replaces `connect`.
/** What the native DuckDB calls of one test do: the instance closes they count, and a connect that replaces the real one. */
interface Native {
  instanceCloses: number;
  readonly connect: () => Promise<DuckDBConnection>;
}

// The tests of a file run at the same time (@zukhruf/nx ADR 0026), so the
// prototype is replaced once, here, and each call answers with the Native of
// the onNative scope it runs in; outside one, the real calls run alone.
const natives = new AsyncLocalStorage<Native>();
const {
  connect: { value: realConnect },
  closeSync: { value: realClose },
} = Object.getOwnPropertyDescriptors(DuckDBInstance.prototype);
if (realConnect === undefined || realClose === undefined)
  throw new Error('DuckDBInstance has no connect or closeSync of its own');
Object.assign(DuckDBInstance.prototype, {
  connect(this: DuckDBInstance) {
    return (natives.getStore()?.connect ?? realConnect).call(this);
  },
  closeSync(this: DuckDBInstance) {
    const native = natives.getStore();
    if (native) native.instanceCloses += 1;
    realClose.call(this);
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
  const written: unknown[] = [];
  for (const [database, value] of [
    [first, 1],
    [second, 2],
  ] as const) {
    await database.connection.run('CREATE TABLE isolated (value INTEGER)');
    await database.connection.run('INSERT INTO isolated VALUES ($1)', [value]);
    const rows = await database.connection.runAndReadAll(
      'SELECT * FROM isolated',
    );
    written.push(rows.getRowObjectsJson());
  }
  assert.deepEqual(written, [[{ value: 1 }], [{ value: 2 }]]);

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

test('DuckDB connection failure releases the acquired native instance', async () => {
  const failure = new Error('connection failed');
  const native: Native = {
    instanceCloses: 0,
    connect: async () => {
      throw failure;
    },
  };

  await assert.rejects(
    onNative(native, () => new DuckDB().database()),
    failure,
  );
  assert.equal(native.instanceCloses, 1);
});
