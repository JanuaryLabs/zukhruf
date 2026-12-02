import assert from 'node:assert/strict';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';

import { createClock } from '@sinonjs/fake-timers';

import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';
import { SchemaDriftError } from '@zukhruf/schema-drift';
import { open } from '@zukhruf/sqlite-open';

import { Notifications } from './index.ts';
import { hear } from './testing/program.ts';

function storedSchema(database: DatabaseSync) {
  return database
    .prepare(
      `SELECT name, sql FROM sqlite_schema WHERE name LIKE 'zukhruf_notify%' ORDER BY name`,
    )
    .all();
}

function recordedRelease(database: DatabaseSync) {
  return database
    .prepare('SELECT version FROM zukhruf_notify_version')
    .all()
    .map(({ version }) => version);
}

// A later release made the file: it records a later version, and its shape
// differs from this release's, here by an index this release declares and
// the later one dropped. No public operation of this release makes that
// file, so the later release's write is SQL.
function laterReleaseFile(path: string) {
  using database = open(path);
  Notifications.install(database, { rows: 'keep' });
  database.exec(`UPDATE zukhruf_notify_version SET version = '999.0.0';
    DROP INDEX zukhruf_notify_listener_position`);
}

describe('the host installs the tables, and the constructor only checks them', () => {
  it('a construction on a file with no tables throws SchemaDriftError that names each table as missing, and makes no table', async () => {
    await using folder = await new TemporaryFiles().directory('notify-');
    const path = join(folder.path, 'app.sqlite');

    assert.throws(
      () => new Notifications({ path, clock: createClock() }),
      (error) => {
        assert.ok(error instanceof SchemaDriftError);
        assert.ok(error.objects.length > 0);
        assert.ok(error.objects.every(({ drift }) => drift === 'missing'));
        assert.ok(
          error.objects.some(({ name }) => name === 'zukhruf_notify_queue'),
          'zukhruf_notify_queue is named',
        );
        return true;
      },
    );
    using database = open(path);
    assert.deepEqual(storedSchema(database), []);
  });

  it('a construction on tables whose release row is gone throws SchemaDriftError that names zukhruf_notify_version as stale', async () => {
    await using folder = await new TemporaryFiles().directory('notify-');
    using database = open(join(folder.path, 'app.sqlite'));
    Notifications.install(database, { rows: 'keep' });
    // Tables that no install recorded: no public operation deletes the row.
    database.exec('DELETE FROM zukhruf_notify_version');

    assert.throws(
      () => new Notifications({ database, clock: createClock() }),
      (error) => {
        assert.ok(error instanceof SchemaDriftError);
        assert.deepEqual(error.objects, [
          { name: 'zukhruf_notify_version', kind: 'table', drift: 'stale' },
        ]);
        return true;
      },
    );
  });

  it('a construction on tables in another shape throws SchemaDriftError that names the object, and leaves the file as it is', async () => {
    await using folder = await new TemporaryFiles().directory('notify-');
    using database = open(join(folder.path, 'app.sqlite'));
    Notifications.install(database, { rows: 'keep' });
    // A file of this release whose index differs, as the source between two
    // releases can make it. No public operation makes another shape.
    database.exec(`DROP INDEX zukhruf_notify_listener_position;
      CREATE INDEX zukhruf_notify_listener_position ON zukhruf_notify_listener (position, id)`);
    const before = storedSchema(database);

    assert.throws(
      () => new Notifications({ database, clock: createClock() }),
      (error) => {
        assert.ok(error instanceof SchemaDriftError);
        assert.deepEqual(
          error.objects.map(({ name, drift }) => ({ name, drift })),
          [{ name: 'zukhruf_notify_listener_position', drift: 'stale' }],
        );
        return true;
      },
    );
    assert.deepEqual(storedSchema(database), before);
  });

  it('a construction on a file that a later release recorded works on it as it is', async (t) => {
    await using folder = await new TemporaryFiles().directory('notify-');
    const path = join(folder.path, 'app.sqlite');
    laterReleaseFile(path);
    const before = (() => {
      using database = open(path);
      return storedSchema(database);
    })();

    {
      await using notifications = new Notifications({
        path,
        clock: createClock(),
      });
      const heard = hear(notifications);
      await notifications.listen('jobs');
      notifications.notify('jobs', 'email');

      assert.deepEqual(
        (await heard.count(1, { signal: t.signal })).map(
          ({ payload }) => payload,
        ),
        ['email'],
      );
    }
    using database = open(path);
    assert.deepEqual(storedSchema(database), before);
    assert.deepEqual(recordedRelease(database), ['999.0.0']);
  });

  it('an install on a file that a later release recorded changes nothing', async () => {
    await using folder = await new TemporaryFiles().directory('notify-');
    const path = join(folder.path, 'app.sqlite');
    laterReleaseFile(path);
    using database = open(path);
    const before = storedSchema(database);

    Notifications.install(database, { rows: 'keep' });

    assert.deepEqual(storedSchema(database), before);
    assert.deepEqual(recordedRelease(database), ['999.0.0']);
  });

  it('a construction on tables that fit and record an earlier release works, and leaves the earlier release recorded', async (t) => {
    await using folder = await new TemporaryFiles().directory('notify-');
    using database = open(join(folder.path, 'app.sqlite'));
    Notifications.install(database, { rows: 'keep' });
    // An earlier release with the tables of this one: no public operation
    // records an earlier version.
    database.exec(`UPDATE zukhruf_notify_version SET version = '0.0.0'`);

    {
      await using notifications = new Notifications({
        database,
        clock: createClock(),
      });
      const heard = hear(notifications);
      await notifications.listen('jobs');
      notifications.notify('jobs', 'email');

      assert.deepEqual(
        (await heard.count(1, { signal: t.signal })).map(
          ({ payload }) => payload,
        ),
        ['email'],
      );
    }
    assert.deepEqual(recordedRelease(database), ['0.0.0']);
  });

  void test.each(
    [
      { rows: 'keep', outcome: 'keeps', channels: ['jobs'] },
      { rows: 'replace', outcome: 'drops', channels: [] },
    ] as const,
    ({ rows, outcome, channels }) =>
      it(`an install with rows '${rows}' on a stale channel table ${outcome} the channels it stored`, async () => {
        await using folder = await new TemporaryFiles().directory('notify-');
        const path = join(folder.path, 'app.sqlite');
        using database = open(path);
        Notifications.install(database, { rows: 'keep' });
        await using listening = new Notifications({
          path,
          clock: createClock(),
        });
        await listening.listen('jobs');
        // A channel table in another shape, as a release with one more
        // column left it. No public operation makes another shape.
        database.exec(
          'ALTER TABLE zukhruf_notify_channel ADD COLUMN later TEXT',
        );

        Notifications.install(database, { rows });

        assert.deepEqual(
          database
            .prepare('SELECT channel FROM zukhruf_notify_channel')
            .all()
            .map(({ channel }) => channel),
          channels,
        );
      }),
  );
});
