import assert from 'node:assert/strict';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';

import { createClock } from '@sinonjs/fake-timers';

import { SqliteDatabase } from '@zukhruf/database/sqlite';
import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';
import { SchemaDriftError } from '@zukhruf/schema-drift';
import { SqliteDeclaration } from '@zukhruf/schema-drift/sqlite';
import { WriteAheadLog, open } from '@zukhruf/sqlite-open';

import { Notifications } from './index.ts';
import { hear } from './testing/program.ts';
import { NotificationsThread } from './thread/index.ts';

function storedSchema(database: DatabaseSync) {
  return database
    .prepare(
      `SELECT name, sql FROM sqlite_schema WHERE name LIKE 'zukhruf_notify%' ORDER BY name`,
    )
    .all();
}

function storedNames(database: DatabaseSync) {
  return storedSchema(database).map(({ name }) => name);
}

const notifyTables = [
  'zukhruf_notify_channel',
  'zukhruf_notify_listener',
  'zukhruf_notify_listener_position',
  'zukhruf_notify_queue',
];

/** The first operation of each verb that provisions. The main thread's notify throws, and listen rejects. */
const firstCalls = [
  {
    verb: 'listen',
    call: (notifications: Notifications) => notifications.listen('jobs'),
  },
  {
    verb: 'notify',
    call: (notifications: Notifications) => notifications.notify('jobs', 'a'),
  },
] as const;

// A file of 0.8.x: its install applied this declaration, the three tables of
// today and the version table, and recorded its release in the row. No
// operation of this release makes the version table, so the file is made as
// the install of 0.8.x made it.
function fileOfRelease08(database: DatabaseSync) {
  new SqliteDeclaration(
    [
      `CREATE TABLE zukhruf_notify_queue (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    channel TEXT NOT NULL,
    payload TEXT NOT NULL,
    process_id INTEGER NOT NULL
  ) STRICT`,
      `CREATE TABLE zukhruf_notify_listener (
    id TEXT PRIMARY KEY,
    address TEXT NOT NULL UNIQUE,
    position INTEGER NOT NULL,
    process_id INTEGER NOT NULL
  ) STRICT`,
      `CREATE INDEX zukhruf_notify_listener_position ON zukhruf_notify_listener (position)`,
      `CREATE TABLE zukhruf_notify_channel (
    channel TEXT NOT NULL,
    listener TEXT NOT NULL,
    PRIMARY KEY (channel, listener)
  ) STRICT, WITHOUT ROWID`,
      `CREATE TABLE zukhruf_notify_version (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    version TEXT NOT NULL
  ) STRICT`,
    ],
    { name: '@zukhruf/sqlite-notify/schema' },
  ).apply(database, { rows: 'keep' });
  database
    .prepare(
      `INSERT INTO zukhruf_notify_version (singleton, version) VALUES (1, '0.8.70')`,
    )
    .run();
}

describe('the first listen or notify provisions the tables, and the construction runs no query', () => {
  void test.each(firstCalls, ({ verb, call }) =>
    it(`a construction on a new file makes no table, and the first ${verb} makes the tables`, async () => {
      await using folder = await new TemporaryFiles().directory('notify-');
      using connection = open(join(folder.path, 'app.sqlite'), {
        journal: new WriteAheadLog({ synchronous: 'full' }),
      });
      await using notifications = new Notifications(
        new SqliteDatabase(connection),
        { clock: createClock() },
      );
      const constructed = storedNames(connection);

      await Promise.try(() => call(notifications));

      assert.deepEqual(
        { constructed, called: storedNames(connection) },
        { constructed: [], called: notifyTables },
      );
    }),
  );

  void test.each(firstCalls, ({ verb, call }) =>
    it(`the first ${verb} on a database with migrate: false and no tables throws SchemaDriftError that names each table as missing, and makes none`, async () => {
      await using folder = await new TemporaryFiles().directory('notify-');
      using connection = open(join(folder.path, 'app.sqlite'), {
        journal: new WriteAheadLog({ synchronous: 'full' }),
      });
      await using notifications = new Notifications(
        new SqliteDatabase(connection, { migrate: false }),
        { clock: createClock() },
      );

      const called = await Promise.try(() => call(notifications)).then(
        () => undefined,
        (error: unknown) => error,
      );

      assert.ok(called instanceof SchemaDriftError, String(called));
      assert.deepEqual(
        called.objects
          .map(({ name, drift }) => ({ name, drift }))
          .toSorted((a, b) => a.name.localeCompare(b.name)),
        notifyTables.map((name) => ({ name, drift: 'missing' })),
      );
      assert.deepEqual(storedNames(connection), []);
    }),
  );

  void test.each(firstCalls, ({ verb, call }) =>
    it(`the first ${verb} on a file of 0.8.x throws SchemaDriftError that names zukhruf_notify_version as removed with its row, and changes nothing`, async () => {
      await using folder = await new TemporaryFiles().directory('notify-');
      using connection = open(join(folder.path, 'app.sqlite'), {
        journal: new WriteAheadLog({ synchronous: 'full' }),
      });
      fileOfRelease08(connection);
      const before = storedSchema(connection);
      await using notifications = new Notifications(
        new SqliteDatabase(connection),
        { clock: createClock() },
      );

      const called = await Promise.try(() => call(notifications)).then(
        () => undefined,
        (error: unknown) => error,
      );

      assert.ok(called instanceof SchemaDriftError, String(called));
      assert.deepEqual(called.objects, [
        {
          name: 'zukhruf_notify_version',
          kind: 'table',
          drift: 'removed',
          rows: 1,
        },
      ]);
      assert.match(
        called.message,
        /zukhruf_notify_version \(table\) is removed and has 1 rows/,
      );
      assert.deepEqual(storedSchema(connection), before);
      assert.deepEqual(
        connection
          .prepare('SELECT version FROM zukhruf_notify_version')
          .all()
          .map(({ version }) => version),
        ['0.8.70'],
      );
    }),
  );

  it("a second Notifications over the same database finds the tables and the first one's rows: the first one's listener hears its notify", async (t) => {
    await using folder = await new TemporaryFiles().directory('notify-');
    using connection = open(join(folder.path, 'app.sqlite'), {
      journal: new WriteAheadLog({ synchronous: 'full' }),
    });
    const database = new SqliteDatabase(connection);
    await using listener = new Notifications(database, {
      clock: createClock(),
    });
    const heard = hear(listener);
    await listener.listen('jobs');
    await using sender = new Notifications(database, { clock: createClock() });

    sender.notify('jobs', 'email');

    assert.deepEqual(
      (await heard.count(1, { signal: t.signal })).map((n) => n.payload),
      ['email'],
    );
    assert.deepEqual(heard.errors, []);
  });

  it('the first notify of a database on a channel table in another shape keeps the channels that it stored', async (t) => {
    await using folder = await new TemporaryFiles().directory('notify-');
    const path = join(folder.path, 'app.sqlite');
    using listenerConnection = open(path, {
      journal: new WriteAheadLog({ synchronous: 'full' }),
    });
    await using listener = new Notifications(
      new SqliteDatabase(listenerConnection),
      { clock: createClock() },
    );
    const heard = hear(listener);
    await listener.listen('jobs');
    // A channel table in another shape, as a release with one more column
    // left it. No operation makes another shape.
    listenerConnection.exec(
      'ALTER TABLE zukhruf_notify_channel ADD COLUMN later TEXT',
    );
    using senderConnection = open(path, {
      journal: new WriteAheadLog({ synchronous: 'full' }),
    });
    await using sender = new Notifications(
      new SqliteDatabase(senderConnection),
      { clock: createClock() },
    );

    sender.notify('jobs', 'email');

    assert.deepEqual(
      senderConnection
        .prepare('SELECT channel FROM zukhruf_notify_channel')
        .all()
        .map(({ channel }) => channel),
      ['jobs'],
    );
    assert.deepEqual(
      (await heard.count(1, { signal: t.signal })).map((n) => n.payload),
      ['email'],
    );
  });

  it("a first notify that the rollback of the host's transaction undoes provisions again at the next notify", async () => {
    await using folder = await new TemporaryFiles().directory('notify-');
    using connection = open(join(folder.path, 'app.sqlite'), {
      journal: new WriteAheadLog({ synchronous: 'full' }),
    });
    const database = new SqliteDatabase(connection);
    await using notifications = new Notifications(database, {
      clock: createClock(),
    });
    const rollback = new Error('roll back');
    assert.throws(
      () =>
        database.transaction(() => {
          notifications.notify('jobs', 'undone');
          throw rollback;
        }),
      rollback,
    );
    const undone = storedNames(connection);

    notifications.notify('jobs', 'kept');

    assert.deepEqual(undone, []);
    assert.deepEqual(
      connection
        .prepare('SELECT payload FROM zukhruf_notify_queue')
        .all()
        .map(({ payload }) => payload),
      ['kept'],
    );
  });

  void test.each(
    [
      {
        verb: 'listen',
        call: (notifications: NotificationsThread) =>
          notifications.listen('jobs'),
      },
      {
        verb: 'notify',
        call: (notifications: NotificationsThread) =>
          notifications.notify('jobs', 'a'),
      },
    ],
    ({ verb, call }) =>
      it(`the thread's first ${verb} on a file of 0.8.x rejects with a SchemaDriftError that names zukhruf_notify_version as removed with its row`, async () => {
        await using folder = await new TemporaryFiles().directory('notify-');
        const path = join(folder.path, 'app.sqlite');
        {
          using connection = open(path, {
            journal: new WriteAheadLog({ synchronous: 'full' }),
          });
          fileOfRelease08(connection);
        }
        await using notifications = new NotificationsThread({
          path,
          clock: createClock(),
        });

        const called = await call(notifications).then(
          () => undefined,
          (error: unknown) => error,
        );

        assert.ok(called instanceof SchemaDriftError, String(called));
        assert.deepEqual(called.objects, [
          {
            name: 'zukhruf_notify_version',
            kind: 'table',
            drift: 'removed',
            rows: 1,
          },
        ]);
        assert.match(
          called.message,
          /zukhruf_notify_version \(table\) is removed and has 1 rows/,
        );
      }),
  );

  it('a thread makes no table at its construction, and its first call makes the tables in its thread', async () => {
    await using folder = await new TemporaryFiles().directory('notify-');
    const path = join(folder.path, 'app.sqlite');
    using reader = open(path);
    await using notifications = new NotificationsThread({
      path,
      clock: createClock(),
    });
    const constructed = storedNames(reader);

    await notifications.listen('jobs');

    assert.deepEqual(
      { constructed, called: storedNames(reader) },
      { constructed: [], called: notifyTables },
    );
  });
});
