import assert from 'node:assert/strict';
import { chmod, rm, stat, writeFile } from 'node:fs/promises';
import { describe, test } from 'node:test';
import { setImmediate } from 'node:timers/promises';

import { createClock } from '@sinonjs/fake-timers';
import { waitFor } from '@testrig/eventually';
import { it } from '@testrig/parameterized';

import { untilAborted } from '@zukhruf/async';
import { SqliteDatabase } from '@zukhruf/database/sqlite';
import { TemporaryFiles } from '@zukhruf/fs';
import { Command } from '@zukhruf/process';
import { WriteAheadLog, open } from '@zukhruf/sqlite-open';

import {
  DeniedError,
  DisposedError,
  MissingError,
  Notifications,
  UnavailableError,
} from './index.ts';
import {
  first,
  hear,
  listenerAddresses,
  startProgram,
} from './testing/program.ts';
import { NotificationsThread } from './thread/index.ts';

const numbered = (prefix: string, count: number) =>
  Array.from({ length: count }, (_, i) => `${prefix}${i}`);

describe('other programs fail', () => {
  test('a killed listener program: a later send removes its rows and its socket file, and the other listener gets every notification', async (t) => {
    await using folder = await new TemporaryFiles().directory('notify-');
    const path = `${folder.path}/app.sqlite`;
    await using alive = await startProgram(path, { signal: t.signal });
    await using killed = await startProgram(path, { signal: t.signal });
    alive.do({ do: 'listen', channel: 'jobs' });
    killed.do({ do: 'listen', channel: 'jobs' });
    await alive.printedOne((p) => p.event === 'listened');
    await killed.printedOne((p) => p.event === 'listened');
    const address = first(killed.addresses());
    killed.process.signal('SIGKILL');
    await killed.process.ended;
    assert.ok((await stat(address)).isSocket());
    using senderConnection = open(path, {
      journal: new WriteAheadLog({ synchronous: 'full' }),
    });
    await using sender = new Notifications(
      new SqliteDatabase(senderConnection),
      { clock: createClock() },
    );
    const errors = hear(sender).errors;

    let sent = 0;
    await waitFor(
      () => {
        sender.notify('jobs', `n${sent++}`);
        assert.deepEqual(killed.addresses(), []);
      },
      { signal: t.signal },
    );
    await waitFor(() => assert.rejects(stat(address), { code: 'ENOENT' }), {
      signal: t.signal,
    });

    assert.deepEqual(
      (await alive.heard(sent)).map((n) => n.payload),
      numbered('n', sent),
    );
    assert.deepEqual(errors, []);
  });

  test('a hung listener program (SIGSTOP): the other listener gets each notification meanwhile; after SIGCONT the hung one gets every row once, in order', async (t) => {
    await using folder = await new TemporaryFiles().directory('notify-');
    const path = `${folder.path}/app.sqlite`;
    await using alive = await startProgram(path, { signal: t.signal });
    await using hung = await startProgram(path, { signal: t.signal });
    await using sender = await startProgram(path, { signal: t.signal });
    alive.do({ do: 'listen', channel: 'jobs' });
    hung.do({ do: 'listen', channel: 'jobs' });
    await alive.printedOne((p) => p.event === 'listened');
    await hung.printedOne((p) => p.event === 'listened');
    hung.process.signal('SIGSTOP');

    const payloads = numbered('n', 200);
    const newest: unknown[] = [];
    for (const [i, payload] of payloads.entries()) {
      sender.do({ do: 'notify', channel: 'jobs', payloads: [payload] });
      newest.push((await alive.heard(i + 1)).at(-1)?.payload);
    }
    assert.deepEqual(newest, payloads);
    hung.process.signal('SIGCONT');
    await hung.heard(200);
    // A marker committed after the last: a doubled row would come before it.
    sender.do({ do: 'notify', channel: 'jobs', payloads: ['marker'] });

    assert.deepEqual(
      (await alive.heard(201)).map((n) => n.payload),
      [...payloads, 'marker'],
    );
    assert.deepEqual(
      (await hung.heard(201)).map((n) => n.payload),
      [...payloads, 'marker'],
    );
    assert.deepEqual(
      sender.printed.filter((p) => p.event === 'error'),
      [],
    );
  });

  test('two sender programs at once: the listener program gets every row once, each series in its order', async (t) => {
    await using folder = await new TemporaryFiles().directory('notify-');
    const path = `${folder.path}/app.sqlite`;
    await using listener = await startProgram(path, { signal: t.signal });
    // SQLite has no line for its write lock, so on a busy disk one sender can keep
    // the other out for longer than the default of 5 s.
    const sender = { signal: t.signal, busyTimeout: 240_000 };
    await using a = await startProgram(path, sender);
    await using b = await startProgram(path, sender);
    listener.do({ do: 'listen', channel: 'jobs' });
    await listener.printedOne((p) => p.event === 'listened');

    a.do({ do: 'notify', channel: 'jobs', payloads: numbered('a', 300) });
    b.do({ do: 'notify', channel: 'jobs', payloads: numbered('b', 300) });

    await a.printedOne((p) => p.event === 'sent');
    await b.printedOne((p) => p.event === 'sent');
    await listener.heard(600);
    // A marker committed after the last: a doubled row would come before it.
    a.do({ do: 'notify', channel: 'jobs', payloads: ['marker'] });
    const payloads = (await listener.heard(601)).map((n) => String(n.payload));
    assert.equal(payloads.at(-1), 'marker');
    assert.equal(payloads.length, 601);
    assert.deepEqual(
      payloads.filter((p) => p.startsWith('a')),
      numbered('a', 300),
    );
    assert.deepEqual(
      payloads.filter((p) => p.startsWith('b')),
      numbered('b', 300),
    );
  });

  test('a sender program that commits one notification each microtask, while a wake is in flight, delivers every row by wakes alone', async (t) => {
    await using folder = await new TemporaryFiles().directory('notify-');
    const path = `${folder.path}/app.sqlite`;
    // The clock never moves, so only wakes deliver.
    using listenerConnection = open(path, {
      journal: new WriteAheadLog({ synchronous: 'full' }),
    });
    await using listener = new Notifications(
      new SqliteDatabase(listenerConnection),
      { clock: createClock() },
    );
    const heard = hear(listener);
    await listener.listen('jobs');
    await using sender = await startProgram(path, { signal: t.signal });

    for (const round of [0, 1, 2])
      sender.do({
        do: 'notify',
        channel: 'jobs',
        payloads: numbered(`r${round}-`, 50),
        turns: 'microtask',
      });

    assert.deepEqual(
      (await heard.count(150, { signal: t.signal })).map((n) => n.payload),
      [...numbered('r0-', 50), ...numbered('r1-', 50), ...numbered('r2-', 50)],
    );
  });

  test('a sender program that woke a listener and never disposed exits on its own', async (t) => {
    await using folder = await new TemporaryFiles().directory('notify-');
    const path = `${folder.path}/app.sqlite`;
    using listenerConnection = open(path, {
      journal: new WriteAheadLog({ synchronous: 'full' }),
    });
    await using listener = new Notifications(
      new SqliteDatabase(listenerConnection),
      { clock: createClock() },
    );
    const heard = hear(listener);
    await listener.listen('jobs');
    await using sender = await startProgram(path, { signal: t.signal });

    sender.do({ do: 'notify and leave', channel: 'jobs', payload: 'bye' });

    await heard.count(1, { signal: t.signal });
    assert.equal(
      (await untilAborted(sender.process.ended, t.signal)).exitCode,
      0,
    );
  });
});

describe('dispose and unlisten', () => {
  test('a sender program that disposes right after its notify, before its first connect, still wakes the listener', async (t) => {
    await using folder = await new TemporaryFiles().directory('notify-');
    const path = `${folder.path}/app.sqlite`;
    // The clock never moves, so only the wake delivers.
    using listenerConnection = open(path, {
      journal: new WriteAheadLog({ synchronous: 'full' }),
    });
    await using listener = new Notifications(
      new SqliteDatabase(listenerConnection),
      { clock: createClock() },
    );
    const heard = hear(listener);
    await listener.listen('jobs');
    await using sender = await startProgram(path, { signal: t.signal });

    sender.do({ do: 'notify and dispose', channel: 'jobs', payload: 'last' });

    await sender.printedOne((p) => p.event === 'disposed');
    assert.deepEqual(
      (await heard.count(1, { signal: t.signal })).map((n) => n.payload),
      ['last'],
    );
  });

  test('unlisten stops the channel at once; the last unlisten removes the rows and the socket file; repeated calls do nothing', async (t) => {
    await using folder = await new TemporaryFiles().directory('notify-');
    const path = `${folder.path}/app.sqlite`;
    using connection = open(path, {
      journal: new WriteAheadLog({ synchronous: 'full' }),
    });
    await using notifications = new Notifications(
      new SqliteDatabase(connection),
      { clock: createClock() },
    );
    const heard = hear(notifications);
    await notifications.listen('jobs');
    await notifications.listen('jobs');
    await notifications.listen('mail');
    const address = first(listenerAddresses(path, process.pid));

    // The unlisten waits behind a listen that is still running, and the wake
    // of "unheard" is read before the unlisten gets its turn.
    const listening = notifications.listen('news');
    notifications.notify('jobs', 'unheard');
    const stopped = notifications.unlisten('jobs');
    notifications.notify('mail', 'heard');
    await listening;
    await stopped;
    await notifications.unlisten('jobs');
    assert.deepEqual(
      (await heard.count(1, { signal: t.signal })).map((n) => n.payload),
      ['heard'],
    );
    assert.equal(listenerAddresses(path, process.pid).length, 1);

    await notifications.unlisten('news');
    await notifications.unlisten('mail');

    assert.deepEqual(listenerAddresses(path, process.pid), []);
    await assert.rejects(stat(address), { code: 'ENOENT' });
    notifications.notify('mail', 'after');
    await setImmediate();
    assert.deepEqual(
      heard.notifications.map((n) => n.payload),
      ['heard'],
    );
    assert.deepEqual(heard.errors, []);
  });

  test('two listen calls at once register one listener row, and each channel gets its notifications', async (t) => {
    await using folder = await new TemporaryFiles().directory('notify-');
    const path = `${folder.path}/app.sqlite`;
    using connection = open(path, {
      journal: new WriteAheadLog({ synchronous: 'full' }),
    });
    await using notifications = new Notifications(
      new SqliteDatabase(connection),
      { clock: createClock() },
    );
    const heard = hear(notifications);

    await Promise.all([
      notifications.listen('jobs'),
      notifications.listen('mail'),
    ]);
    notifications.notify('jobs', 'job');
    notifications.notify('mail', 'letter');

    assert.equal(listenerAddresses(path, process.pid).length, 1);
    assert.deepEqual(
      (await heard.count(2, { signal: t.signal })).map((n) => n.payload),
      ['job', 'letter'],
    );
    assert.deepEqual(heard.errors, []);
  });

  test("dispose closes the listener's own connection and leaves the host's connection open", async () => {
    await using folder = await new TemporaryFiles().directory('notify-');
    const path = `${folder.path}/app.sqlite`;
    using database = open(path, {
      journal: new WriteAheadLog({ synchronous: 'full' }),
    });
    const notifications = new Notifications(new SqliteDatabase(database), {
      clock: createClock(),
    });
    await notifications.listen('jobs');
    notifications.notify('jobs', 'email');

    await notifications[Symbol.asyncDispose]();

    assert.equal(database.prepare('SELECT 1 AS one').get()?.['one'], 1);
    // The listener's connection is closed, so the file has no WAL connection
    // left but the host's: the host can switch the journal.
    assert.equal(
      database.prepare('PRAGMA journal_mode = DELETE').get()?.['journal_mode'],
      'delete',
    );
  });

  void it.each(
    [
      {
        name: 'that disposes and closes its database in the same turn exits with no error',
        then: 'const disposed = notifications[Symbol.asyncDispose](); database.close(); await disposed;',
        warnings: [],
      },
      {
        name: 'that closes its database in the same turn with no dispose exits with no error',
        then: 'database.close(); await setImmediate();',
        warnings: [],
      },
      {
        name: 'that drops the table of the listeners in the same turn gets the failed read as a warning',
        then: "database.exec('DROP TABLE zukhruf_notify_listener'); await setImmediate();",
        warnings: ['no such table: zukhruf_notify_listener'],
      },
    ],
    ({ name, then, warnings }) =>
      test(`a sender program whose transaction removes the rows of a dead listener and ${name}`, async (t) => {
        await using folder = await new TemporaryFiles().directory('notify-');
        const path = `${folder.path}/app.sqlite`;
        await using killed = await startProgram(path, { signal: t.signal });
        killed.do({ do: 'listen', channel: 'jobs' });
        await killed.printedOne((p) => p.event === 'listened');
        const address = first(killed.addresses());
        try {
          killed.process.signal('SIGKILL');
          await killed.process.ended;

          const sender = await new Command(
            process.execPath,
            [
              '--input-type=module',
              '--eval',
              `
import { setImmediate } from 'node:timers/promises';
import { SqliteDatabase } from '@zukhruf/database/sqlite';
import { WriteAheadLog, open } from '@zukhruf/sqlite-open';
import { transaction } from '@zukhruf/sqlite-transaction';
import { Notifications } from ${JSON.stringify(new URL('./index.ts', import.meta.url).href)};

const database = open(${JSON.stringify(path)}, { journal: new WriteAheadLog({ synchronous: 'full' }) });
const notifications = new Notifications(new SqliteDatabase(database), { clock: globalThis });
const warnings = [];
notifications.on('warning', (warning) => warnings.push(warning.message));
const listeners = database.prepare('SELECT id FROM zukhruf_notify_listener');
// The first notify finds the listener dead, and a later one removes its rows.
do {
  await setImmediate();
  transaction(database, () => notifications.notify('jobs'), { mode: 'immediate' });
} while (listeners.all().length > 0);
${then}
process.stdout.write(JSON.stringify(warnings));
`,
            ],
            { name: 'sender', env: process.env, clock: globalThis },
          ).run({ signal: t.signal });

          assert.equal(sender.stderr, '');
          assert.equal(sender.exitCode, 0);
          assert.deepEqual(JSON.parse(sender.stdout), warnings);
        } finally {
          // No sender can read that the rows are gone, so the file stays.
          await rm(address, { force: true });
        }
      }),
  );
});

describe('errors', () => {
  test('a call after dispose throws DisposedError, and a second dispose resolves', async () => {
    await using folder = await new TemporaryFiles().directory('notify-');
    using connection = open(`${folder.path}/app.sqlite`, {
      journal: new WriteAheadLog({ synchronous: 'full' }),
    });
    const notifications = new Notifications(new SqliteDatabase(connection), {
      clock: createClock(),
    });
    await notifications.listen('jobs');

    await notifications[Symbol.asyncDispose]();

    assert.throws(() => notifications.notify('jobs'), DisposedError);
    await assert.rejects(notifications.listen('jobs'), DisposedError);
    await assert.rejects(notifications.unlisten('jobs'), DisposedError);
    await notifications[Symbol.asyncDispose]();
  });

  test('a notification listener that throws sends its error to error, and the next notifications of the read still come', async (t) => {
    await using folder = await new TemporaryFiles().directory('notify-');
    const path = `${folder.path}/app.sqlite`;
    using connection = open(path, {
      journal: new WriteAheadLog({ synchronous: 'full' }),
    });
    await using notifications = new Notifications(
      new SqliteDatabase(connection),
      { clock: createClock() },
    );
    const heard = hear(notifications);
    const thrown = new Error('handler');
    notifications.once('notification', () => {
      throw thrown;
    });
    await notifications.listen('jobs');

    notifications.notify('jobs', 'first');
    notifications.notify('jobs', 'second');

    assert.deepEqual(
      (await heard.count(2, { signal: t.signal })).map((n) => n.payload),
      ['first', 'second'],
    );
    assert.deepEqual(heard.errors, [thrown]);
  });

  test(
    "a database in memory is a TypeError; the thread's first call on a missing folder is a MissingError, and on a denied file a DeniedError",
    {
      skip: process.getuid?.() === 0 && 'root reads a file of mode 000',
    },
    async () => {
      await using folder = await new TemporaryFiles().directory('notify-');
      using memory = open(':memory:');
      const denied = `${folder.path}/denied.sqlite`;
      await writeFile(denied, '');
      await chmod(denied, 0o000);

      assert.throws(
        () =>
          new Notifications(new SqliteDatabase(memory), {
            clock: createClock(),
          }),
        TypeError,
      );
      await using missing = new NotificationsThread({
        path: `${folder.path}/missing/app.sqlite`,
        clock: createClock(),
      });
      await assert.rejects(
        missing.listen('jobs'),
        (error) =>
          error instanceof MissingError && error instanceof UnavailableError,
      );
      await using refused = new NotificationsThread({
        path: denied,
        clock: createClock(),
      });
      await assert.rejects(refused.notify('jobs'), DeniedError);
    },
  );
});
