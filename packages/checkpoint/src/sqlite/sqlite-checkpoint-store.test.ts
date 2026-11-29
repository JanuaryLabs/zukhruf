import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';
import { open } from '@zukhruf/sqlite-open';

import { ConsumerGroup, CorruptCheckpointError } from '../index.ts';
import { SqliteCheckpointStore, type SqliteWrite } from '../sqlite.ts';
import { position, text } from '../testing/formats.ts';

const inbox = { stream: 'messages', partition: 'inbox' };

test('a new store over the same database keeps the checkpoints', async () => {
  using database = open(':memory:');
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
