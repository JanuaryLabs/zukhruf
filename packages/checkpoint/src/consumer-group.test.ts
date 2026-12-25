import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';

import { SqliteDatabase } from '@zukhruf/database/sqlite';
import { test } from '@zukhruf/parameterized-test';
import { open } from '@zukhruf/sqlite-open';

import {
  CheckpointStore,
  ConsumerGroup,
  type Format,
  IncompatibleCheckpointError,
  type PartitionContext,
} from './index.ts';
import { position, text } from './testing/formats.ts';

const inbox = { stream: 'messages', partition: 'inbox' };

type Owner = PartitionContext<number, 'sqlite'>;

/** A consumer group over a store of SQLite in memory, and its connection. */
function grouped(): Disposable & {
  readonly connection: DatabaseSync;
  readonly store: CheckpointStore<'sqlite'>;
  readonly group: ConsumerGroup<'sqlite'>;
} {
  const connection = open(':memory:');
  const store = new CheckpointStore(new SqliteDatabase(connection));
  return {
    connection,
    store,
    group: new ConsumerGroup('copy', store),
    [Symbol.dispose]: () => connection.close(),
  };
}

// The error of the database for each verb: the table that the verb reads or
// writes is gone, so node:sqlite throws.
void test.each(
  [
    {
      label: 'claim',
      table: 'zukhruf_checkpoints',
      call: (group: ConsumerGroup<'sqlite'>) => group.claim(inbox, position),
    },
    {
      label: 'get',
      table: 'zukhruf_checkpoint_states',
      call: async (_: ConsumerGroup<'sqlite'>, owner: Owner) =>
        owner.state('seen', text).get('a'),
    },
    {
      label: 'scan',
      table: 'zukhruf_checkpoint_states',
      call: async (_: ConsumerGroup<'sqlite'>, owner: Owner) =>
        Array.fromAsync(owner.state('seen', text).entries()),
    },
    {
      label: 'list',
      table: 'zukhruf_checkpoints',
      call: (group: ConsumerGroup<'sqlite'>) => Array.fromAsync(group.list()),
    },
    {
      label: 'reset',
      table: 'zukhruf_checkpoint_states',
      call: (group: ConsumerGroup<'sqlite'>) => group.reset(inbox),
    },
  ] as const,
  ({ label, table, call }) =>
    test(`an error of the database in the store's ${label} reaches the caller as it is`, async () => {
      using opened = grouped();
      const owner = await opened.group.claim(inbox, position);
      opened.connection.exec(`DROP TABLE ${table}`);

      await assert.rejects(call(opened.group, owner), (thrown) => {
        assert.ok(Error.isError(thrown));
        assert.equal(thrown.message, `no such table: ${table}`);
        return true;
      });
    }),
);

test('a commit that the database refuses rejects with its error, and a retry commits the kept changes', async () => {
  using opened = grouped();
  const { connection, group } = opened;
  const context = await group.claim(inbox, position);
  context.state('seen', text).set('a', 'kept');
  connection.exec(
    `CREATE TRIGGER refuse BEFORE UPDATE OF position ON zukhruf_checkpoints BEGIN SELECT RAISE(ABORT, 'the disk is full'); END`,
  );

  await assert.rejects(context.commit(1), /the disk is full/);
  assert.deepEqual(await Array.fromAsync(group.list()), []);
  assert.equal(context.checkpoint, undefined);

  connection.exec('DROP TRIGGER refuse');
  assert.deepEqual(await context.commit(1), { position: 1, checkpointId: 1 });
  const reader = await group.claim(inbox, position);
  assert.equal(await reader.state('seen', text).get('a'), 'kept');
});

test('a claim over SQLite whose signal aborts after the call returned resolves, because it took the partition before that', async () => {
  using opened = grouped();
  const { group } = opened;
  await (await group.claim(inbox, position)).commit(1);
  const controller = new AbortController();

  const claimed = group.claim(inbox, position, { signal: controller.signal });
  controller.abort(new Error('stopped'));

  const context = await claimed;
  assert.deepEqual(context.checkpoint, { position: 1, checkpointId: 1 });
  assert.deepEqual(await context.commit(2), { position: 2, checkpointId: 2 });
});

test('a commit whose signal aborted rejects with its reason, writes nothing, and a retry commits the kept changes', async () => {
  using opened = grouped();
  const { group } = opened;
  const context = await group.claim(inbox, position);
  context.state('seen', text).set('a', 'kept');
  const reason = new Error('stopped');

  await assert.rejects(
    context.commit(1, { signal: AbortSignal.abort(reason) }),
    (thrown) => {
      assert.equal(thrown, reason);
      return true;
    },
  );
  assert.deepEqual(await Array.fromAsync(group.list()), []);

  await context.commit(1);
  const reader = await group.claim(inbox, position);
  assert.equal(await reader.state('seen', text).get('a'), 'kept');
});

test('a claim whose stored position decode cannot read rejects with IncompatibleCheckpointError, with the key, the version and the cause', async () => {
  using opened = grouped();
  const { store } = opened;
  await (
    await new ConsumerGroup('copy', store).claim(inbox, position)
  ).commit(1);
  const cause = new TypeError('version 1 is gone');
  const strict: Format<number> = {
    version: 2,
    encode: (value) => value,
    decode: () => {
      throw cause;
    },
  };

  await assert.rejects(
    new ConsumerGroup('copy', store).claim(inbox, strict),
    (error) => {
      assert.ok(error instanceof IncompatibleCheckpointError);
      assert.deepEqual(error.key, { consumerGroup: 'copy', ...inbox });
      assert.equal(error.version, 1);
      assert.equal(error.cause, cause);
      return true;
    },
  );
});

test('a map state read whose stored value decode cannot read rejects with IncompatibleCheckpointError, with the key, the version and the cause', async () => {
  using opened = grouped();
  const { store } = opened;
  const writer = await new ConsumerGroup('copy', store).claim(inbox, position);
  writer.state('seen', text).set('a', 'old');
  await writer.commit(1);
  const cause = new TypeError('version 1 is gone');
  const strict: Format<string> = {
    version: 2,
    encode: (value) => value,
    decode: () => {
      throw cause;
    },
  };
  const seen = (
    await new ConsumerGroup('copy', store).claim(inbox, position)
  ).state('seen', strict);

  const incompatible = (error: unknown) => {
    assert.ok(error instanceof IncompatibleCheckpointError);
    assert.deepEqual(error.key, { consumerGroup: 'copy', ...inbox });
    assert.equal(error.version, 1);
    assert.equal(error.cause, cause);
    return true;
  };
  await assert.rejects(seen.get('a'), incompatible);
  await assert.rejects(Array.fromAsync(seen.entries()), incompatible);
});

test('get, has and entries give the changes of the context over the committed values', async () => {
  using opened = grouped();
  const { store } = opened;
  const group = new ConsumerGroup('copy', store);
  const writer = await group.claim(inbox, position);
  writer.state('seen', text).set('a', '1');
  writer.state('seen', text).set('b', '2');
  await writer.commit(1);
  const seen = (await group.claim(inbox, position)).state('seen', text);

  seen.delete('a');
  seen.set('b', '22');
  seen.set('c', '3');

  assert.equal(await seen.get('a'), undefined);
  assert.equal(await seen.has('a'), false);
  assert.equal(await seen.get('b'), '22');
  assert.equal(await seen.has('c'), true);
  assert.deepEqual(
    (await Array.fromAsync(seen.entries())).toSorted(([a], [b]) =>
      a.localeCompare(b),
    ),
    [
      ['b', '22'],
      ['c', '3'],
    ],
  );

  seen.clear();
  seen.set('d', '4');

  assert.equal(await seen.get('b'), undefined);
  assert.equal(await seen.has('b'), false);
  assert.deepEqual(await Array.fromAsync(seen.entries()), [['d', '4']]);
});

test('each commit writes only the keys set, deleted or cleared since the last commit', async () => {
  using opened = grouped();
  const { connection, group } = opened;
  const context = await group.claim(inbox, position);
  const seen = context.state('seen', text);
  const changes = connection.prepare('SELECT total_changes() AS rows');
  const rows = () => Number(changes.get()?.['rows']);
  const written: number[] = [];
  const commit = async (checkpoint: number) => {
    const before = rows();
    await context.commit(checkpoint);
    written.push(rows() - before);
  };

  seen.set('a', '1');
  seen.set('b', '2');
  await commit(1);
  seen.set('c', '3');
  await commit(2);
  seen.delete('a');
  await commit(3);
  seen.clear();
  await commit(4);
  await commit(5);

  // Each commit also updates the row of the checkpoint. A commit that wrote
  // the unchanged keys again would show nothing to a reader: only the rows
  // that the database changed show it.
  assert.deepEqual(written, [3, 2, 2, 3, 1]);
  assert.deepEqual((await group.claim(inbox, position)).checkpoint, {
    position: 5,
    checkpointId: 5,
  });
});

test('a commit gives its write the database of its transaction', async () => {
  using opened = grouped();
  const context = await opened.group.claim(inbox, position);
  const seen: boolean[] = [];

  await context.commit(1, {
    write: (transaction) => {
      seen.push(transaction.connection === opened.connection);
      seen.push(transaction.connection.isTransaction);
      return undefined;
    },
  });

  assert.deepEqual(seen, [true, true]);
});

void test.each(
  [
    {
      call: 'claim',
      run: (_: Owner, group: ConsumerGroup<'sqlite'>, signal: AbortSignal) =>
        group.claim(inbox, position, { signal }),
    },
    {
      call: 'get',
      run: (owner: Owner, _: ConsumerGroup<'sqlite'>, signal: AbortSignal) =>
        owner.state('seen', text).get('a', { signal }),
    },
    {
      call: 'has',
      run: (owner: Owner, _: ConsumerGroup<'sqlite'>, signal: AbortSignal) =>
        owner.state('seen', text).has('a', { signal }),
    },
    {
      call: 'entries',
      run: (owner: Owner, _: ConsumerGroup<'sqlite'>, signal: AbortSignal) =>
        Array.fromAsync(owner.state('seen', text).entries({ signal })),
    },
    {
      call: 'list',
      run: (_: Owner, group: ConsumerGroup<'sqlite'>, signal: AbortSignal) =>
        Array.fromAsync(group.list({ signal })),
    },
    {
      call: 'reset',
      run: (_: Owner, group: ConsumerGroup<'sqlite'>, signal: AbortSignal) =>
        group.reset(inbox, { signal }),
    },
  ] as const,
  ({ call, run }) =>
    test(`an aborted signal rejects ${call} with its reason and changes nothing`, async () => {
      using opened = grouped();
      const { group } = opened;
      const owner = await group.claim(inbox, position);
      owner.state('seen', text).set('a', 'kept');
      await owner.commit(1);
      const reason = new Error('stopped');

      await assert.rejects(
        run(owner, group, AbortSignal.abort(reason)),
        (thrown) => {
          assert.equal(thrown, reason);
          return true;
        },
      );

      assert.deepEqual(await owner.commit(2), { position: 2, checkpointId: 2 });
      const reader = await group.claim(inbox, position);
      assert.deepEqual(reader.checkpoint, { position: 2, checkpointId: 2 });
      assert.equal(await reader.state('seen', text).get('a'), 'kept');
    }),
);
