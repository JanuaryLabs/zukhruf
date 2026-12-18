import assert from 'node:assert/strict';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';

import { untilAborted } from '@zukhruf/async';
import { SqliteDatabase } from '@zukhruf/database/sqlite';
import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';
import { SchemaDriftError } from '@zukhruf/schema-drift';
import { SqliteDeclaration } from '@zukhruf/schema-drift/sqlite';
import {
  type Notification,
  Notifications,
  QueueFullError,
} from '@zukhruf/sqlite-notify';
import { open } from '@zukhruf/sqlite-open';

import { SqliteJobQueue } from './index.ts';
import { queueDeclaration } from './schema.ts';
import { id } from './testing/job-id.ts';
import { openQueueFile } from './testing/queue-file.ts';

// The queue's own objects: the notifier's tables come at its own first call.
function storedSchema(database: DatabaseSync) {
  return database
    .prepare(
      `SELECT name, sql FROM sqlite_schema WHERE name LIKE 'pgboss%' ORDER BY name`,
    )
    .all();
}

function storedNames(database: DatabaseSync) {
  return storedSchema(database).map(({ name }) => name);
}

function columns(database: DatabaseSync, table: string) {
  return database
    .prepare('SELECT name FROM pragma_table_info(?)')
    .all(table)
    .map(({ name }) => name);
}

const queueObjects = [
  'pgboss_job',
  'pgboss_job_exclusive_i',
  'pgboss_job_fetch_i',
  'pgboss_job_key_strict_fifo_heads_i',
  'pgboss_job_key_strict_fifo_i',
  'pgboss_job_lease_i',
  'pgboss_job_short_i',
  'pgboss_job_singleton_i',
  'pgboss_job_stately_i',
  'pgboss_job_throttle_i',
  'pgboss_queue',
  'pgboss_schedule',
  'pgboss_version',
];

// pg-boss's channel (node_modules/pg-boss/dist/plans.js:1190-1192).
const channel = 'pgboss_454650302e472074f72063fd';

const timers = () =>
  process.getActiveResourcesInfo().filter((resource) => resource === 'Timeout')
    .length;

// A queue that a release of the queue stored a job in, on its own
// connection, which the test then closes.
async function fileWithAJob(path: string) {
  using connection = openQueueFile(path);
  const earlier = new SqliteJobQueue(new SqliteDatabase(connection), {
    schedule: false,
    supervise: false,
  });
  try {
    await earlier.createQueue('jobs');
    await earlier.send('jobs', { n: 1 }, { id: id(1) });
  } finally {
    await earlier.stop({ graceful: false });
  }
}

/** The first call of each verb that runs without a queue first. */
const firstCalls = [
  {
    verb: 'start',
    call: async (queue: SqliteJobQueue) => {
      await queue.start();
      await queue.stop({ graceful: false });
    },
  },
  {
    verb: 'createQueue',
    call: (queue: SqliteJobQueue) => queue.createQueue('jobs'),
  },
  { verb: 'getQueues', call: (queue: SqliteJobQueue) => queue.getQueues() },
] as const;

describe("the first call provisions the queue's tables, and the construction runs no query", () => {
  void test.each(firstCalls, ({ verb, call }) =>
    it(`a construction on a new file makes no table, and the first ${verb} makes the queue's tables`, async () => {
      await using dir = await new TemporaryFiles().directory('queue-');
      using connection = openQueueFile(join(dir.path, 'queue.sqlite'));
      const queue = new SqliteJobQueue(new SqliteDatabase(connection), {
        schedule: false,
        supervise: false,
      });
      const constructed = storedNames(connection);

      await call(queue);

      assert.deepEqual(
        { constructed, called: storedNames(connection) },
        { constructed: [], called: queueObjects },
      );
    }),
  );

  it('a start on a database with migrate: false and no tables throws SchemaDriftError that names each object as missing, makes no table, and arms no timer', async () => {
    await using dir = await new TemporaryFiles().directory('queue-');
    using connection = openQueueFile(join(dir.path, 'queue.sqlite'));
    const queue = new SqliteJobQueue(
      new SqliteDatabase(connection, { migrate: false }),
      { schedule: false, supervise: false },
    );
    const before = timers();
    try {
      const started = await queue.start().then(
        () => undefined,
        (error: unknown) => error,
      );

      assert.ok(started instanceof SchemaDriftError, String(started));
      assert.deepEqual(
        started.objects
          .map(({ name, drift }) => ({ name, drift }))
          .toSorted((a, b) => a.name.localeCompare(b.name)),
        queueObjects.map((name) => ({ name, drift: 'missing' })),
      );
      assert.deepEqual(storedNames(connection), []);
      assert.equal(timers(), before);
    } finally {
      await queue.stop({ graceful: false });
    }
  });

  it('a queue in memory provisions its tables itself and works its jobs', async () => {
    using connection = open(':memory:');
    const queue = new SqliteJobQueue(new SqliteDatabase(connection), {
      schedule: false,
      supervise: false,
    });
    try {
      await queue.start();
      await queue.createQueue('jobs');
      await queue.send('jobs', { n: 1 }, { id: id(1) });

      const fetched = await queue.fetch('jobs');

      assert.deepEqual(
        fetched.map((job) => job.id),
        [id(1)],
      );
    } finally {
      await queue.stop({ graceful: false });
    }
  });

  it("a stop leaves the host's connection open, and a start after it runs on the same database", async () => {
    await using dir = await new TemporaryFiles().directory('queue-');
    using connection = openQueueFile(join(dir.path, 'queue.sqlite'));
    const queue = new SqliteJobQueue(new SqliteDatabase(connection), {
      schedule: false,
      supervise: false,
    });
    try {
      await queue.start();
      await queue.createQueue('jobs');
      await queue.stop();

      await queue.start();
      await queue.send('jobs', { n: 1 }, { id: id(1) });

      assert.equal(connection.isOpen, true);
      assert.deepEqual(
        (await queue.findJobs('jobs')).map((job) => job.id),
        [id(1)],
      );
    } finally {
      await queue.stop({ graceful: false });
    }
  });
});

describe('a file that an earlier release made', () => {
  // ADR 0013, point 3: a newer release brings an older file up to date.
  it('the first call on a file whose job table lacks a column of this release adds the column and keeps the jobs', async () => {
    await using dir = await new TemporaryFiles().directory('queue-');
    const path = join(dir.path, 'queue.sqlite');
    await fileWithAJob(path);
    {
      // An earlier release had no group_tier. No public operation makes
      // another shape, so the column goes in SQL.
      using earlier = open(path);
      earlier.exec('ALTER TABLE pgboss_job DROP COLUMN group_tier');
    }
    using connection = openQueueFile(path);
    const queue = new SqliteJobQueue(new SqliteDatabase(connection), {
      schedule: false,
      supervise: false,
    });

    const found = await queue.findJobs('jobs');

    assert.deepEqual(
      found.map((job) => job.id),
      [id(1)],
    );
    assert.ok(columns(connection, 'pgboss_job').includes('group_tier'));
  });

  it('the first call on a file whose CREATE statements differ only in their pg-boss citations rebuilds no table and keeps the jobs', async () => {
    await using dir = await new TemporaryFiles().directory('queue-');
    const path = join(dir.path, 'queue.sqlite');
    await fileWithAJob(path);
    const before = (() => {
      // An earlier release cited other lines of pg-boss in the comments of
      // its CREATE statements, as 12.38.2 did before the port to 12.39.0. No
      // public operation makes that text, so it is written in SQL, with
      // SQLite's defensive mode off so that writable_schema can change
      // sqlite_schema.
      using database = open(path, { defensive: false });
      database.exec('PRAGMA writable_schema = ON');
      const update = database.prepare(
        'UPDATE sqlite_schema SET sql = ? WHERE name = ?',
      );
      for (const { name, sql } of database
        .prepare('SELECT name, sql FROM sqlite_schema WHERE sql IS NOT NULL')
        .all())
        update.run(
          String(sql).replaceAll(
            /(\.js:(?:\s*--\s*)?)\d+(?:-\d+)?/g,
            (_, cite: string) => `${cite}1`,
          ),
          String(name),
        );
      database.exec('PRAGMA writable_schema = OFF');
      return storedSchema(database);
    })();
    assert.match(
      String(before.find(({ name }) => name === 'pgboss_job')?.sql),
      /plans\.js:\s*--\s*1\)/,
    );
    using connection = openQueueFile(path);
    const queue = new SqliteJobQueue(new SqliteDatabase(connection), {
      schedule: false,
      supervise: false,
    });

    const found = await queue.findJobs('jobs');

    assert.deepEqual(
      found.map((job) => job.id),
      [id(1)],
    );
    assert.deepEqual(storedSchema(connection), before);
  });

  it('the first call on a file of 0.8.x rebuilds pgboss_version without its version column and keeps the cron claim', async () => {
    await using dir = await new TemporaryFiles().directory('queue-');
    const path = join(dir.path, 'queue.sqlite');
    {
      // The install of 0.8.x applied the declaration of today with a version
      // column in pgboss_version, and recorded its release in the one row.
      // No operation of this release makes that column, so the file is made
      // as the install of 0.8.x made it.
      using earlier = open(path);
      new SqliteDeclaration(
        queueDeclaration.statements.map((statement) =>
          statement.startsWith('CREATE TABLE pgboss_version')
            ? `CREATE TABLE pgboss_version (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    version TEXT,
    cron_on TEXT
  )`
            : statement,
        ),
        { name: queueDeclaration.name },
      ).apply(earlier, { rows: 'keep' });
      earlier.exec(`INSERT INTO pgboss_version (singleton, version, cron_on)
        VALUES (1, '0.8.70', '2026-01-01T00:00:00.000Z')`);
    }
    using connection = openQueueFile(path);
    const queue = new SqliteJobQueue(new SqliteDatabase(connection), {
      schedule: false,
      supervise: false,
    });

    await queue.getQueues();

    assert.deepEqual(columns(connection, 'pgboss_version'), [
      'singleton',
      'cron_on',
    ]);
    assert.deepEqual(
      connection
        .prepare('SELECT cron_on FROM pgboss_version')
        .all()
        .map(({ cron_on }) => cron_on),
      ['2026-01-01T00:00:00.000Z'],
    );
  });

  it('a start on a file that this release made runs while another connection holds the write lock', async () => {
    await using dir = await new TemporaryFiles().directory('queue-');
    const path = join(dir.path, 'queue.sqlite');
    await fileWithAJob(path);
    using writer = open(path);
    writer.exec('BEGIN IMMEDIATE');
    using connection = openQueueFile(path);
    const queue = new SqliteJobQueue(new SqliteDatabase(connection), {
      schedule: false,
      supervise: false,
    });
    try {
      await queue.start();

      assert.deepEqual(
        (await queue.findJobs('jobs')).map((job) => job.id),
        [id(1)],
      );
    } finally {
      await queue.stop({ graceful: false });
      writer.exec('ROLLBACK');
    }
  });
});

describe('a send whose transaction rolls back', () => {
  // The database forgets a provision only on a rollback of its own
  // transaction (@zukhruf/database README, "Write your own rows in the
  // transaction of a store").
  it('after it made the tables of the notifications leaves them to the next call: a listener on the same database then hears a send', async (t) => {
    await using dir = await new TemporaryFiles().directory('queue-');
    using connection = openQueueFile(join(dir.path, 'queue.sqlite'));
    const database = new SqliteDatabase(connection);
    const queue = new SqliteJobQueue(database, {
      schedule: false,
      supervise: false,
    });
    await using listener = new Notifications(database, { clock: globalThis });
    try {
      await queue.start();
      await queue.createQueue('jobs', { notify: true });
      // The first send makes the tables of the notifications in its
      // transaction, then fails: a listener far behind, which the trigger
      // writes as the tables are recorded, fills the queue of the
      // notifications. No public operation puts a listener that far behind.
      connection.exec(`CREATE TRIGGER far_behind AFTER INSERT ON zukhruf_schema_drift
        WHEN NEW.name = 'zukhruf_notify_listener' AND NEW.kind = 'table'
        BEGIN
          INSERT INTO zukhruf_notify_listener (id, address, position, process_id)
            VALUES ('behind', 'nowhere', -2000000, 0);
        END`);
      await assert.rejects(
        queue.send('jobs', null, { id: id(1) }),
        QueueFullError,
      );
      connection.exec('DROP TRIGGER far_behind');
      const heard = Promise.withResolvers<Notification>();
      listener.on('notification', heard.resolve);

      await listener.listen(channel);
      await queue.send('jobs', null, { id: id(2) });

      const notification = await untilAborted(heard.promise, t.signal);
      assert.deepEqual(
        { channel: notification.channel, payload: notification.payload },
        { channel, payload: 'jobs' },
      );
      assert.deepEqual(
        (await queue.findJobs('jobs')).map((job) => job.id),
        [id(2)],
      );
    } finally {
      await queue.stop({ graceful: false });
    }
  });
});
