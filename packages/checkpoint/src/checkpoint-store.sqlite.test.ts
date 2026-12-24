import assert from 'node:assert/strict';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

import {
  SqliteDatabase,
  type SqliteDatabaseTransaction,
} from '@zukhruf/database/sqlite';
import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';
import { SchemaDriftError } from '@zukhruf/schema-drift';
import { open } from '@zukhruf/sqlite-open';

import {
  CheckpointStore,
  ConsumerGroup,
  CorruptCheckpointError,
} from './index.ts';
import {
  type WriteSubject,
  checkpointStoreWriteContract,
} from './testing/contract/checkpoint-store-write.ts';
import {
  type StoreSubject,
  checkpointStoreContract,
} from './testing/contract/checkpoint-store.ts';
import { position, text } from './testing/formats.ts';
import { inSmallHeap } from './testing/small-heap.ts';

const inbox = { stream: 'messages', partition: 'inbox' };

/** A store over a new SQLite database: in memory, or in a file of its own. */
async function opened(where: 'memory' | 'file'): Promise<
  AsyncDisposable & {
    readonly connection: DatabaseSync;
    readonly store: CheckpointStore<'sqlite'>;
  }
> {
  const folder = await new TemporaryFiles().directory('checkpoint-');
  const connection = open(
    where === 'memory' ? ':memory:' : join(folder.path, 'checkpoints.sqlite'),
  );
  return {
    connection,
    store: new CheckpointStore(new SqliteDatabase(connection)),
    [Symbol.asyncDispose]: async () => {
      connection.close();
      await folder[Symbol.asyncDispose]();
    },
  };
}

function count(connection: DatabaseSync, table: string): number {
  return Number(
    connection.prepare(`SELECT count(*) AS rows FROM ${table}`).get()?.['rows'],
  );
}

checkpointStoreContract(storeSubject('memory'));

checkpointStoreContract(storeSubject('file'));

/** A store in a database of `where`, which can make its tables stale. */
function storeSubject(where: 'memory' | 'file'): StoreSubject<'sqlite'> {
  return {
    name: `CheckpointStore over SQLite in ${where === 'memory' ? 'memory' : 'a file'}`,
    open: async () => {
      const database = await opened(where);
      return {
        ...database,
        stale: async () => {
          database.connection
            .exec(`ALTER TABLE zukhruf_checkpoints ADD COLUMN note TEXT;
            ALTER TABLE zukhruf_checkpoint_states ADD COLUMN note TEXT`);
          return new CheckpointStore(new SqliteDatabase(database.connection));
        },
      };
    },
  };
}

checkpointStoreWriteContract(writeSubject('memory'));

checkpointStoreWriteContract(writeSubject('file'));

/** The output table of the write contract, in a database of `where`. */
function writeSubject(where: 'memory' | 'file'): WriteSubject<'sqlite'> {
  return {
    name: `CheckpointStore over SQLite in a ${where}`,
    open: async () => {
      const database = await opened(where);
      const { connection } = database;
      connection.exec('CREATE TABLE output (row TEXT NOT NULL)');
      const ran: string[] = [];
      const insert = (transaction: SqliteDatabaseTransaction, row: string) => {
        ran.push(row);
        transaction.connection
          .prepare('INSERT INTO output (row) VALUES (?)')
          .run(row);
      };
      return {
        ...database,
        write: (row) => (transaction) => {
          insert(transaction, row);
          return undefined;
        },
        failingWrite: (row, error) => (transaction) => {
          insert(transaction, row);
          throw error;
        },
        outputs: async () =>
          connection
            .prepare('SELECT row FROM output ORDER BY rowid')
            .all()
            .map(({ row }) => String(row)),
        states: async () => count(connection, 'zukhruf_checkpoint_states'),
        ran: () => ran,
      };
    },
  };
}

test('a commit on SQLite runs its write and saves the checkpoint in its transaction before the call returns', async () => {
  await using database = await opened('memory');
  const { connection } = database;
  const context = await new ConsumerGroup('copy', database.store).claim(
    inbox,
    position,
  );
  context.state('seen', text).set('a', 'x');
  let inTransaction = false;

  const committed = context.commit(1, {
    write: (transaction) => {
      inTransaction = transaction.connection.isTransaction;
      return undefined;
    },
  });
  const saved = {
    inTransaction,
    open: connection.isTransaction,
    states: count(connection, 'zukhruf_checkpoint_states'),
    checkpoint: connection
      .prepare('SELECT checkpoint_id FROM zukhruf_checkpoints')
      .get()?.['checkpoint_id'],
  };
  await committed;

  assert.deepEqual(saved, {
    inTransaction: true,
    open: false,
    states: 1,
    checkpoint: 1,
  });
});

test('a SQLite write that gives a promise is refused, and the commit writes nothing', async () => {
  await using database = await opened('memory');
  const { connection } = database;
  connection.exec('CREATE TABLE output (row TEXT NOT NULL)');
  const group = new ConsumerGroup('copy', database.store);
  const context = await group.claim(inbox, position);

  await assert.rejects(
    context.commit(1, {
      // @ts-expect-error -- the type refuses an async write; this proves the runtime check for JavaScript callers
      write: async (transaction) => {
        transaction.connection
          .prepare("INSERT INTO output (row) VALUES ('late')")
          .run();
      },
    }),
    TypeError,
  );

  assert.equal(count(connection, 'output'), 0);
  assert.deepEqual(await Array.fromAsync(group.list()), []);
});

test('a SQLite write of a reset that gives a promise is refused, and the reset changes nothing', async () => {
  await using database = await opened('memory');
  const { connection } = database;
  connection.exec('CREATE TABLE output (row TEXT NOT NULL)');
  const group = new ConsumerGroup('copy', database.store);
  const owner = await group.claim(inbox, position);
  await owner.commit(1);

  await assert.rejects(
    group.reset(inbox, {
      // @ts-expect-error -- the type refuses an async write; this proves the runtime check for JavaScript callers
      write: async (transaction) => {
        transaction.connection
          .prepare("INSERT INTO output (row) VALUES ('late')")
          .run();
      },
    }),
    TypeError,
  );

  assert.equal(count(connection, 'output'), 0);
  assert.deepEqual(await owner.commit(2), { position: 2, checkpointId: 2 });
});

test('with migrate false, the first claim over a database with no tables throws SchemaDriftError that names both tables as missing, and makes no table', async () => {
  using connection = open(':memory:');
  const group = new ConsumerGroup(
    'copy',
    new CheckpointStore(new SqliteDatabase(connection, { migrate: false })),
  );

  await assert.rejects(group.claim(inbox, position), (error) => {
    assert.ok(error instanceof SchemaDriftError);
    assert.deepEqual(error.objects, [
      { name: 'zukhruf_checkpoints', kind: 'table', drift: 'missing' },
      { name: 'zukhruf_checkpoint_states', kind: 'table', drift: 'missing' },
    ]);
    return true;
  });
  assert.deepEqual(
    connection.prepare('SELECT name FROM sqlite_schema').all(),
    [],
  );
});

test('with migrate false, the first claim over a table of an older shape throws SchemaDriftError that names it as stale', async () => {
  using connection = open(':memory:');
  await new ConsumerGroup(
    'copy',
    new CheckpointStore(new SqliteDatabase(connection)),
  ).claim(inbox, position);
  // An earlier version of the package made its table with no version column.
  connection.exec(`DROP TABLE zukhruf_checkpoints;
    CREATE TABLE zukhruf_checkpoints (consumer_group TEXT NOT NULL, stream TEXT NOT NULL, partition TEXT NOT NULL, epoch INTEGER NOT NULL, checkpoint_id INTEGER, position TEXT, PRIMARY KEY (consumer_group, stream, partition)) STRICT`);
  const group = new ConsumerGroup(
    'copy',
    new CheckpointStore(new SqliteDatabase(connection, { migrate: false })),
  );

  await assert.rejects(group.claim(inbox, position), (error) => {
    assert.ok(error instanceof SchemaDriftError);
    assert.deepEqual(error.objects, [
      { name: 'zukhruf_checkpoints', kind: 'table', drift: 'stale' },
    ]);
    return true;
  });
});

test('a new store over a new database of the same file keeps the checkpoints', async () => {
  await using folder = await new TemporaryFiles().directory('checkpoint-');
  const path = join(folder.path, 'checkpoints.sqlite');
  {
    using connection = open(path);
    const first = await new ConsumerGroup(
      'copy',
      new CheckpointStore(new SqliteDatabase(connection)),
    ).claim(inbox, position);
    await first.commit(4);
  }
  using connection = open(path);

  const reader = await new ConsumerGroup(
    'copy',
    new CheckpointStore(new SqliteDatabase(connection)),
  ).claim(inbox, position);

  assert.deepEqual(reader.checkpoint, { position: 4, checkpointId: 1 });
});

test('a stored position that is not JSON makes the claim reject with CorruptCheckpointError', async () => {
  await using database = await opened('memory');
  const group = new ConsumerGroup('copy', database.store);
  await (await group.claim(inbox, position)).commit(1);
  // No operation of the package writes a broken row: a fault of the disk or a
  // hand edit does. The test writes it as such a fault would.
  database.connection
    .prepare('UPDATE zukhruf_checkpoints SET position = ? WHERE partition = ?')
    .run('{not json', 'inbox');

  await assert.rejects(group.claim(inbox, position), (error) => {
    assert.ok(error instanceof CorruptCheckpointError);
    assert.deepEqual(error.key, { consumerGroup: 'copy', ...inbox });
    return true;
  });
});

// More rows than one page of the store's reads, so a paused read has rows left.
const names = Array.from(
  { length: 2500 },
  (_, index) => `k${String(index).padStart(4, '0')}`,
);

void test.each(
  [
    {
      read: 'the entries of a map state',
      values: async (group: ConsumerGroup<'sqlite'>) => {
        const context = await group.claim(inbox, position);
        for (const name of names) context.state('seen', text).set(name, name);
        await context.commit(1);
        const reader = await group.claim(inbox, position);
        return mapIterable(
          reader.state('seen', text).entries(),
          ([key]) => key,
        );
      },
    },
    {
      read: 'the list of a consumer group',
      values: async (group: ConsumerGroup<'sqlite'>) => {
        for (const name of names)
          await (
            await group.claim({ stream: 'messages', partition: name }, position)
          ).commit(1);
        return mapIterable(group.list(), ({ partition }) => partition);
      },
    },
  ],
  ({ read, values }) =>
    test(`the host drops a table while ${read} is paused, and the read then gives every row`, async () => {
      await using database = await opened('memory');
      database.connection.exec('CREATE TEMP TABLE stage (row TEXT)');
      const group = new ConsumerGroup('copy', database.store);
      const iterator = (await values(group))[Symbol.asyncIterator]();
      const first = await iterator.next();

      database.connection.exec('DROP TABLE temp.stage');
      const rest = await Array.fromAsync({
        [Symbol.asyncIterator]: () => iterator,
      });

      assert.deepEqual([first.value, ...rest], names);
    }),
);

async function* mapIterable<T>(
  source: AsyncIterable<T>,
  pick: (item: T) => string,
): AsyncIterable<string> {
  for await (const item of source) yield pick(item);
}

// A host's commit over node:sqlite, in a process: `KEYS` values of `SIZE`
// characters in one map state of the database at `PATH`. The values share one
// string, so the state itself takes one value of the heap. The store writes
// one row per statement, so its commit needs no more heap for more values.
const largeCommit = `
  const { DatabaseSync } = await import('node:sqlite');
  const { CheckpointStore, ConsumerGroup } = await import(process.env.ENTRY);
  const { SqliteDatabase } = await import(process.env.DATABASE);
  const connection = new DatabaseSync(process.env.PATH_OF_DATABASE);
  const format = { version: 1, encode: (value) => value, decode: (version, json) => json };
  try {
    const group = new ConsumerGroup('copy', new CheckpointStore(new SqliteDatabase(connection)));
    const context = await group.claim({ stream: 'messages', partition: 'inbox' }, format);
    const body = 'x'.repeat(Number(process.env.SIZE));
    const seen = context.state('seen', format);
    for (let key = 0; key < Number(process.env.KEYS); key++) seen.set(String(key), body);
    await context.commit(1);
  } finally {
    connection.close();
  }
`;

test('a commit of a map state larger than the heap commits in a heap of 24 MB, and every value reads back', async () => {
  await using folder = await new TemporaryFiles().directory('checkpoint-');
  const path = join(folder.path, 'checkpoints.sqlite');
  const keys = 24;
  const size = 1024 * 1024;

  await inSmallHeap(largeCommit, 24, {
    DATABASE: '@zukhruf/database/sqlite',
    PATH_OF_DATABASE: path,
    KEYS: String(keys),
    SIZE: String(size),
  });

  using connection = open(path);
  const reader = await new ConsumerGroup(
    'copy',
    new CheckpointStore(new SqliteDatabase(connection)),
  ).claim(inbox, position);
  assert.deepEqual(reader.checkpoint, { position: 1, checkpointId: 1 });
  const body = 'x'.repeat(size);
  const read = new Set<string>();
  for await (const [key, value] of reader.state('seen', text).entries()) {
    assert.equal(value, body, `the value of ${key} is not the one committed`);
    read.add(key);
  }
  assert.deepEqual(
    read,
    new Set(Array.from({ length: keys }, (_, key) => String(key))),
  );
});

test('a commit whose last value the table refuses writes none of its values, and keeps the checkpoint and the map state as they were', async () => {
  await using database = await opened('memory');
  const group = new ConsumerGroup('copy', database.store);
  const first = await group.claim(inbox, position);
  first.state('seen', text).set('kept', 'committed');
  await first.commit(1);
  const context = await group.claim(inbox, position);
  // The key set last has a version that is not an integer, which the STRICT
  // table refuses.
  for (let key = 0; key < 2500; key++)
    context.state('seen', text).set(String(key), 'new');
  context.state('seen', { ...text, version: 1.5 }).set('last', 'refused');

  await assert.rejects(
    context.commit(2),
    /cannot store REAL value in INTEGER column/,
  );

  const reader = await group.claim(inbox, position);
  assert.deepEqual(reader.checkpoint, { position: 1, checkpointId: 1 });
  assert.deepEqual(
    await Array.fromAsync(reader.state('seen', text).entries()),
    [['kept', 'committed']],
  );
});

test('a trigger that a host makes after the first operation of a store refuses the next commit with its message', async () => {
  await using database = await opened('memory');
  const group = new ConsumerGroup('copy', database.store);
  await (await group.claim(inbox, position)).commit(1);
  const context = await group.claim(inbox, position);
  database.connection.exec(`CREATE TRIGGER refuse_commit
    BEFORE UPDATE ON zukhruf_checkpoints
    BEGIN SELECT RAISE(ABORT, 'refused by the spy'); END`);

  await assert.rejects(context.commit(2), /refused by the spy/);

  assert.equal(
    database.connection
      .prepare('SELECT checkpoint_id FROM zukhruf_checkpoints')
      .get()?.['checkpoint_id'],
    1,
  );
});

test('a new SqliteDatabase over the connection drops a trigger on the store tables at its first operation, and the commit succeeds', async () => {
  using connection = open(':memory:');
  await (
    await new ConsumerGroup(
      'copy',
      new CheckpointStore(new SqliteDatabase(connection)),
    ).claim(inbox, position)
  ).commit(1);
  connection.exec(`CREATE TRIGGER refuse_commit
    BEFORE UPDATE ON zukhruf_checkpoints
    BEGIN SELECT RAISE(ABORT, 'refused by the spy'); END`);
  const group = new ConsumerGroup(
    'copy',
    new CheckpointStore(new SqliteDatabase(connection)),
  );

  const context = await group.claim(inbox, position);
  await context.commit(2);

  assert.deepEqual(
    connection
      .prepare("SELECT name FROM sqlite_schema WHERE type = 'trigger'")
      .all(),
    [],
  );
  const reader = await group.claim(inbox, position);
  assert.deepEqual(reader.checkpoint, { position: 2, checkpointId: 2 });
});
