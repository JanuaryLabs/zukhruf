import assert from 'node:assert/strict';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';

import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';
import { SchemaDriftError } from '@zukhruf/schema-drift';
import { open } from '@zukhruf/sqlite-open';

import { SqliteJobQueue } from './index.ts';

// The queue's own objects: install also makes the tables of sqlite-notify.
function storedSchema(database: DatabaseSync) {
  return database
    .prepare(
      `SELECT name, sql FROM sqlite_schema WHERE name LIKE 'pgboss%' ORDER BY name`,
    )
    .all();
}

function recordedRelease(database: DatabaseSync) {
  return database
    .prepare('SELECT version FROM pgboss_version')
    .all()
    .map(({ version }) => version);
}

// A later release made the file: it records a later version, and its shape
// differs from this release's, here by an index this release declares and
// the later one dropped. No public operation of this release makes that
// file, so the later release's write is SQL.
function laterReleaseFile(path: string) {
  using database = open(path);
  SqliteJobQueue.install(database, { rows: 'keep' });
  database.exec(`UPDATE pgboss_version SET version = '999.0.0';
    DROP INDEX pgboss_job_fetch_i`);
}

const timers = () =>
  process.getActiveResourcesInfo().filter((resource) => resource === 'Timeout')
    .length;

describe('the host installs the tables, and start() only checks them', () => {
  it('a start on a file whose notify tables drift throws SchemaDriftError that names the notify object, and arms no timer', async () => {
    await using dir = await new TemporaryFiles().directory('queue-install-');
    const path = join(dir.path, 'queue.sqlite');
    {
      using database = open(path);
      SqliteJobQueue.install(database, { rows: 'keep' });
      // The queue's tables fit, and the index of notify's differs, as the
      // source between two releases can make it. No public operation makes
      // another shape.
      database.exec(`DROP INDEX zukhruf_notify_listener_position;
        CREATE INDEX zukhruf_notify_listener_position ON zukhruf_notify_listener (position, id)`);
    }
    const queue = new SqliteJobQueue({
      path,
      schedule: false,
      supervise: false,
    });
    const before = timers();
    try {
      await assert.rejects(queue.start(), (error) => {
        assert.ok(error instanceof SchemaDriftError);
        assert.deepEqual(
          error.objects.map(({ name, drift }) => ({ name, drift })),
          [{ name: 'zukhruf_notify_listener_position', drift: 'stale' }],
        );
        return true;
      });

      assert.equal(timers(), before);
    } finally {
      await queue.stop({ graceful: false, close: true });
    }
  });

  it('a start on a file with no tables throws SchemaDriftError that names each object as missing, and makes no table', async () => {
    await using dir = await new TemporaryFiles().directory('queue-install-');
    const path = join(dir.path, 'queue.sqlite');
    const queue = new SqliteJobQueue({
      path,
      schedule: false,
      supervise: false,
    });
    try {
      await assert.rejects(queue.start(), (error) => {
        assert.ok(error instanceof SchemaDriftError);
        assert.ok(error.objects.length > 0);
        assert.ok(error.objects.every(({ drift }) => drift === 'missing'));
        assert.ok(
          error.objects.some(({ name }) => name === 'pgboss_job'),
          'pgboss_job is named',
        );
        return true;
      });
    } finally {
      await queue.stop({ graceful: false, close: true });
    }
    using database = open(path);
    assert.deepEqual(
      database
        .prepare(`SELECT name FROM sqlite_schema WHERE name LIKE 'pgboss%'`)
        .all(),
      [],
    );
  });

  it('a start on tables whose release row is gone throws SchemaDriftError that names pgboss_version as stale', async () => {
    using database = open(':memory:');
    SqliteJobQueue.install(database, { rows: 'keep' });
    // Tables that no install recorded: no public operation deletes the row.
    database.exec('DELETE FROM pgboss_version');
    const queue = new SqliteJobQueue({
      database,
      schedule: false,
      supervise: false,
    });
    try {
      await assert.rejects(queue.start(), (error) => {
        assert.ok(error instanceof SchemaDriftError);
        assert.deepEqual(error.objects, [
          { name: 'pgboss_version', kind: 'table', drift: 'stale' },
        ]);
        return true;
      });
    } finally {
      await queue.stop({ graceful: false });
    }
  });

  it('a start on a file that a later release recorded works on it as it is', async () => {
    await using dir = await new TemporaryFiles().directory('queue-install-');
    const path = join(dir.path, 'queue.sqlite');
    laterReleaseFile(path);
    const before = (() => {
      using database = open(path);
      return storedSchema(database);
    })();
    const queue = new SqliteJobQueue({
      path,
      schedule: false,
      supervise: false,
    });
    try {
      await queue.start();
      await queue.createQueue('jobs');
      const sent = await queue.send('jobs', { n: 1 });

      assert.deepEqual(
        (await queue.findJobs('jobs')).map((job) => job.id),
        [sent],
      );
    } finally {
      await queue.stop({ graceful: false, close: true });
    }
    using database = open(path);
    assert.deepEqual(storedSchema(database), before);
    assert.deepEqual(recordedRelease(database), ['999.0.0']);
  });

  it('an install on a file that a later release recorded changes nothing', async () => {
    await using dir = await new TemporaryFiles().directory('queue-install-');
    const path = join(dir.path, 'queue.sqlite');
    laterReleaseFile(path);
    using database = open(path);
    const before = storedSchema(database);

    SqliteJobQueue.install(database, { rows: 'keep' });

    assert.deepEqual(storedSchema(database), before);
    assert.deepEqual(recordedRelease(database), ['999.0.0']);
  });

  it('a start on tables that fit and record an earlier release works, and leaves the earlier release recorded', async () => {
    using database = open(':memory:');
    SqliteJobQueue.install(database, { rows: 'keep' });
    // An earlier release with the schema of this one: no public operation
    // records an earlier version.
    database.exec(`UPDATE pgboss_version SET version = '0.0.0'`);
    const queue = new SqliteJobQueue({
      database,
      schedule: false,
      supervise: false,
    });
    try {
      await queue.start();
      await queue.createQueue('jobs');
    } finally {
      await queue.stop({ graceful: false });
    }
    assert.deepEqual(recordedRelease(database), ['0.0.0']);
  });

  it('refuses a queue that would open a database in memory, which no host can install', () => {
    assert.throws(() => new SqliteJobQueue(':memory:'), {
      name: 'AssertionError',
      message:
        'A queue in memory takes the database of its host: SqliteJobQueue.install(database, { rows }), then new SqliteJobQueue({ database }).',
    });
  });

  void test.each(
    [
      { rows: 'keep', outcome: 'keeps', jobs: (sent: string) => [sent] },
      { rows: 'replace', outcome: 'drops', jobs: () => [] },
    ] as const,
    ({ rows, outcome, jobs }) =>
      it(`an install with rows '${rows}' on a stale job table ${outcome} the jobs it stored`, async () => {
        await using dir = await new TemporaryFiles().directory(
          'queue-install-',
        );
        const path = join(dir.path, 'queue.sqlite');
        {
          using database = open(path);
          SqliteJobQueue.install(database, { rows: 'keep' });
        }
        const earlier = new SqliteJobQueue({
          path,
          schedule: false,
          supervise: false,
        });
        let sent: string;
        try {
          await earlier.start();
          await earlier.createQueue('jobs');
          sent = (await earlier.send('jobs', { n: 1 })) ?? '';
        } finally {
          await earlier.stop({ graceful: false, close: true });
        }
        using database = open(path);
        // A job table in another shape, as a release with one more column
        // left it. No public operation makes another shape.
        database.exec('ALTER TABLE pgboss_job ADD COLUMN later TEXT');

        SqliteJobQueue.install(database, { rows });

        assert.deepEqual(
          database
            .prepare('SELECT id FROM pgboss_job')
            .all()
            .map(({ id }) => id),
          jobs(sent),
        );
      }),
  );
});
