import assert from 'node:assert/strict';
import { join } from 'node:path';

import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';
import { SchemaDriftError } from '@zukhruf/schema-drift';
import { open } from '@zukhruf/sqlite-open';

import { ConsumerGroup, CorruptCheckpointError } from '../index.ts';
import { SqliteCheckpointStore, type SqliteWrite } from '../sqlite.ts';
import { position, text } from '../testing/formats.ts';
import { inSmallHeap } from '../testing/small-heap.ts';

const inbox = { stream: 'messages', partition: 'inbox' };

test('a store over a database with no tables throws SchemaDriftError that names both tables as missing, and makes no table', () => {
  using database = open(':memory:');

  assert.throws(
    () => new SqliteCheckpointStore({ database }),
    (error) => {
      assert.ok(error instanceof SchemaDriftError);
      assert.deepEqual(error.objects, [
        { name: 'zukhruf_checkpoints', kind: 'table', drift: 'missing' },
        { name: 'zukhruf_checkpoint_states', kind: 'table', drift: 'missing' },
      ]);
      return true;
    },
  );
  assert.deepEqual(
    database.prepare('SELECT name FROM sqlite_schema').all(),
    [],
  );
});

test('a store over a table of an older shape throws SchemaDriftError that names it as stale', () => {
  using database = open(':memory:');
  SqliteCheckpointStore.declaration.apply(database, { rows: 'keep' });
  // An earlier version of the package made its table with no version column.
  database.exec(`DROP TABLE zukhruf_checkpoints;
    CREATE TABLE zukhruf_checkpoints (consumer_group TEXT NOT NULL, stream TEXT NOT NULL, partition TEXT NOT NULL, epoch INTEGER NOT NULL, checkpoint_id INTEGER, position TEXT, PRIMARY KEY (consumer_group, stream, partition)) STRICT`);

  assert.throws(
    () => new SqliteCheckpointStore({ database }),
    (error) => {
      assert.ok(error instanceof SchemaDriftError);
      assert.deepEqual(error.objects, [
        { name: 'zukhruf_checkpoints', kind: 'table', drift: 'stale' },
      ]);
      return true;
    },
  );
});

test('a new store over the same database keeps the checkpoints', async () => {
  using database = open(':memory:');
  SqliteCheckpointStore.declaration.apply(database, { rows: 'keep' });
  const first = await new ConsumerGroup(
    'copy',
    new SqliteCheckpointStore({ database }),
  ).claim(inbox, position);
  await first.commit(4);

  const reader = await new ConsumerGroup(
    'copy',
    new SqliteCheckpointStore({ database }),
  ).claim(inbox, position);

  assert.deepEqual(reader.checkpoint, { position: 4, checkpointId: 1 });
});

test('a write that gives a promise is refused, and the commit writes nothing', async () => {
  using database = open(':memory:');
  SqliteCheckpointStore.declaration.apply(database, { rows: 'keep' });
  database.exec('CREATE TABLE output (row TEXT NOT NULL)');
  const group = new ConsumerGroup(
    'copy',
    new SqliteCheckpointStore({ database }),
  );
  const context = await group.claim(inbox, position);

  await assert.rejects(
    context.commit(1, {
      // @ts-expect-error -- the type refuses an async write; this proves the runtime check for JavaScript callers
      write: async (transaction) => {
        transaction.prepare("INSERT INTO output (row) VALUES ('late')").run();
      },
    }),
    TypeError,
  );

  assert.deepEqual(database.prepare('SELECT row FROM output').all(), []);
  assert.deepEqual(await Array.fromAsync(group.list()), []);
});

test('a stored position that is not JSON makes the claim reject with CorruptCheckpointError', async () => {
  using database = open(':memory:');
  SqliteCheckpointStore.declaration.apply(database, { rows: 'keep' });
  const group = new ConsumerGroup(
    'copy',
    new SqliteCheckpointStore({ database }),
  );
  await (await group.claim(inbox, position)).commit(1);
  // No operation of the package writes a broken row: a fault of the disk or a
  // hand edit does. The test writes it as such a fault would.
  database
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
      values: async (group: ConsumerGroup<SqliteWrite>) => {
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
      values: async (group: ConsumerGroup<SqliteWrite>) => {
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
      using database = open(':memory:');
      SqliteCheckpointStore.declaration.apply(database, { rows: 'keep' });
      SqliteCheckpointStore.declaration.apply(database, { rows: 'keep' });
      database.exec('CREATE TEMP TABLE stage (row TEXT)');
      const group = new ConsumerGroup(
        'copy',
        new SqliteCheckpointStore({ database }),
      );
      const iterator = (await values(group))[Symbol.asyncIterator]();
      const first = await iterator.next();

      database.exec('DROP TABLE temp.stage');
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
// characters in one map state of the database at `DATABASE`. The values
// share one string, so the state itself takes one value of the heap. The
// store writes one row per statement, so its commit needs no more heap for
// more values.
const largeCommit = `
  const { DatabaseSync } = await import('node:sqlite');
  const { ConsumerGroup } = await import(process.env.ENTRY);
  const { SqliteCheckpointStore } = await import(process.env.STORE);
  const database = new DatabaseSync(process.env.DATABASE);
  const format = { version: 1, encode: (value) => value, decode: (version, json) => json };
  try {
    const group = new ConsumerGroup('copy', new SqliteCheckpointStore({ database }));
    const context = await group.claim({ stream: 'messages', partition: 'inbox' }, format);
    const body = 'x'.repeat(Number(process.env.SIZE));
    const seen = context.state('seen', format);
    for (let key = 0; key < Number(process.env.KEYS); key++) seen.set(String(key), body);
    await context.commit(1);
  } finally {
    database.close();
  }
`;

test('a commit of a map state larger than the heap commits in a heap of 24 MB, and every value reads back', async () => {
  await using folder = await new TemporaryFiles().directory('checkpoint-');
  const path = join(folder.path, 'checkpoints.sqlite');
  using database = open(path);
  SqliteCheckpointStore.declaration.apply(database, { rows: 'keep' });
  const keys = 24;
  const size = 1024 * 1024;

  await inSmallHeap(largeCommit, 24, 'sqlite', {
    DATABASE: path,
    KEYS: String(keys),
    SIZE: String(size),
  });

  const reader = await new ConsumerGroup(
    'copy',
    new SqliteCheckpointStore({ database }),
  ).claim(inbox, position);
  assert.deepEqual(reader.checkpoint, { position: 1, checkpointId: 1 });
  const body = 'x'.repeat(size);
  const read = new Set<string>();
  for await (const [key, value] of reader.state('seen', text).entries()) {
    assert.ok(value === body, `the value of ${key} is not the one committed`);
    read.add(key);
  }
  assert.deepEqual(
    read,
    new Set(Array.from({ length: keys }, (_, key) => String(key))),
  );
});

test('a commit whose last value the table refuses writes none of its values, and keeps the checkpoint and the map state as they were', async () => {
  using database = open(':memory:');
  SqliteCheckpointStore.declaration.apply(database, { rows: 'keep' });
  const group = new ConsumerGroup(
    'copy',
    new SqliteCheckpointStore({ database }),
  );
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
