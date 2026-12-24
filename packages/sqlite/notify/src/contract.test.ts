import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { ChildProcess } from 'node:child_process';
import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import { once } from 'node:events';
import { stat } from 'node:fs/promises';
import type { DatabaseSync } from 'node:sqlite';
import { describe, test } from 'node:test';
import { setImmediate } from 'node:timers/promises';

import { createClock } from '@sinonjs/fake-timers';

import { type Clock, untilAborted } from '@zukhruf/async';
import { SqliteDatabase } from '@zukhruf/database/sqlite';
import { TemporaryFiles } from '@zukhruf/fs';
import { it } from '@zukhruf/parameterized-test';
import { WriteAheadLog, open } from '@zukhruf/sqlite-open';
import { transaction } from '@zukhruf/sqlite-transaction';

import { Notifications } from './index.ts';
import {
  type ProgramForm,
  first,
  hear,
  listenerAddresses,
  startProgram,
} from './testing/program.ts';
import { NotificationsThread } from './thread/index.ts';

/**
 * The main thread's form over a connection of its own to the file, which its
 * dispose closes after the notifications, as a host closes the connection
 * that it built after the dispose of its store.
 */
class ConnectionClosingNotifications extends Notifications {
  readonly #connection: DatabaseSync;

  constructor(
    path: string,
    options: {
      readonly clock: Clock;
      readonly maxQueuedNotifications?: number;
    },
  ) {
    const connection = open(path, {
      journal: new WriteAheadLog({ synchronous: 'full' }),
    });
    super(new SqliteDatabase(connection), options);
    this.#connection = connection;
  }

  override async [Symbol.asyncDispose](): Promise<void> {
    await super[Symbol.asyncDispose]();
    if (this.#connection.isOpen) this.#connection.close();
  }
}

/**
 * The two forms of the notifications, which keep one contract. The thread's
 * notify is asynchronous and cannot join a caller's transaction, so the
 * claims of a caller's transaction (C2, C4, C7 and the transaction held
 * across an await) run on the main thread only.
 */
const forms: readonly {
  readonly name: ProgramForm;
  make(options: {
    path: string;
    clock: Clock;
  }): Notifications | NotificationsThread;
  /** Asserts that the form's notify refuses with `error`. */
  refuses(
    notify: () => void | Promise<void>,
    error: { name: string; message: string },
  ): Promise<void>;
}[] = [
  {
    name: 'main thread',
    make: ({ path, ...options }) =>
      new ConnectionClosingNotifications(path, options),
    refuses: async (notify, error) => {
      assert.throws(notify, error);
    },
  },
  {
    name: 'thread',
    make: (options) => new NotificationsThread(options),
    refuses: (notify, error) => assert.rejects(Promise.try(notify), error),
  },
];

describe('the contract with other programs', () => {
  void it.each(forms, ({ name: form }) =>
    test(`${form}: C1, C5: each listening program gets the channel, the payload and the sender pid; a program on another channel gets nothing`, async (t) => {
      await using folder = await new TemporaryFiles().directory('notify-');
      const path = `${folder.path}/app.sqlite`;
      const options = { signal: t.signal, form };
      await using first = await startProgram(path, options);
      await using second = await startProgram(path, options);
      await using other = await startProgram(path, options);
      await using sender = await startProgram(path, options);
      first.do({ do: 'listen', channel: 'jobs' });
      second.do({ do: 'listen', channel: 'jobs' });
      other.do({ do: 'listen', channel: 'mail' });
      for (const program of [first, second, other])
        await program.printedOne((p) => p.event === 'listened');

      sender.do({ do: 'notify', channel: 'jobs', payloads: ['email'] });

      const expected = {
        event: 'notification',
        processId: sender.pid,
        channel: 'jobs',
        payload: 'email',
      };
      assert.deepEqual(await first.heard(1), [expected]);
      assert.deepEqual(await second.heard(1), [expected]);
      // Markers committed after "email": a leaked or doubled row would come
      // before them.
      sender.do({ do: 'notify', channel: 'jobs', payloads: ['jobs marker'] });
      other.do({ do: 'notify', channel: 'mail', payloads: ['mail marker'] });
      assert.deepEqual(
        (await first.heard(2)).map((n) => n.payload),
        ['email', 'jobs marker'],
      );
      assert.deepEqual(
        (await second.heard(2)).map((n) => n.payload),
        ['email', 'jobs marker'],
      );
      assert.deepEqual(
        (await other.heard(1)).map((n) => n.payload),
        ['mail marker'],
      );
    }),
  );

  test('C2: a notification of a transaction that rolled back never comes; the next committed one is the only one', async (t) => {
    await using folder = await new TemporaryFiles().directory('notify-');
    const path = `${folder.path}/app.sqlite`;
    await using listener = await startProgram(path, { signal: t.signal });
    await using sender = await startProgram(path, { signal: t.signal });
    listener.do({ do: 'listen', channel: 'jobs' });
    await listener.printedOne((p) => p.event === 'listened');

    sender.do({ do: 'roll back', channel: 'jobs', payload: 'rolled back' });
    await sender.printedOne((p) => p.event === 'rolled back');
    sender.do({ do: 'notify', channel: 'jobs', payloads: ['committed'] });

    await listener.heard(1);
    // The committed one came after the rollback's wake, so the rollback's
    // read is over: had it delivered, it would come first.
    assert.deepEqual(
      listener.notifications.map((n) => n.payload),
      ['committed'],
    );
  });

  void it.each(forms, (form) =>
    test(`${form.name}: C3, C13: a notification committed before listen resolved does not come; one committed after does, by a wake from a sender program that sent before the listener came`, async (t) => {
      await using folder = await new TemporaryFiles().directory('notify-');
      const path = `${folder.path}/app.sqlite`;
      // A listener on another channel keeps "before" from the trim; its clock
      // never moves, so it never writes its position.
      await using keeper = form.make({ path, clock: createClock() });
      await keeper.listen('other');
      await using sender = await startProgram(path, { signal: t.signal });
      sender.do({ do: 'notify', channel: 'jobs', payloads: ['before'] });
      await sender.printedOne((p) => p.event === 'sent');
      await using listener = form.make({ path, clock: createClock() });
      const heard = hear(listener);
      await listener.listen('jobs');

      sender.do({ do: 'notify', channel: 'jobs', payloads: ['after'] });

      assert.deepEqual(
        (await heard.count(1, { signal: t.signal })).map((n) => n.payload),
        ['after'],
      );
    }),
  );

  void it.each(forms, (form) =>
    test(`${form.name}: C3: a later listen on a second channel gets only the rows above the commit of that listen`, async (t) => {
      await using folder = await new TemporaryFiles().directory('notify-');
      const path = `${folder.path}/app.sqlite`;
      // The clock never moves: the listener reads only on a wake.
      await using listener = form.make({ path, clock: createClock() });
      const heard = hear(listener);
      await listener.listen('jobs');
      await using sender = await startProgram(path, { signal: t.signal });
      // Nobody listens on "mail" yet, so nothing reads this row now.
      sender.do({ do: 'notify', channel: 'mail', payloads: ['mail before'] });
      await sender.printedOne((p) => p.event === 'sent');

      await listener.listen('mail');
      sender.do({ do: 'notify', channel: 'mail', payloads: ['mail after'] });

      assert.deepEqual(
        (await heard.count(1, { signal: t.signal })).map((n) => n.payload),
        ['mail after'],
      );
    }),
  );

  test('C4: the notification of a transaction comes after its commit, by the wake on the next microtask', async (t) => {
    await using folder = await new TemporaryFiles().directory('notify-');
    using database = open(`${folder.path}/app.sqlite`, {
      journal: new WriteAheadLog({ synchronous: 'full' }),
    });
    await using notifications = new Notifications(
      new SqliteDatabase(database),
      { clock: createClock() },
    );
    const heard = hear(notifications);
    await notifications.listen('jobs');

    // The listener of the same instance reads with no socket, and its clock
    // never moves: a wake inside the transaction would find no row, and
    // nothing would read again.
    transaction(database, () => notifications.notify('jobs', 'email'), {
      mode: 'immediate',
    });

    assert.deepEqual(await heard.count(1, { signal: t.signal }), [
      { processId: process.pid, channel: 'jobs', payload: 'email' },
    ]);
  });

  void it.each(forms, (form) =>
    test(`${form.name}: C6: the limits of a channel and a payload are Postgres limits in UTF-8 bytes, with its messages`, async () => {
      await using folder = await new TemporaryFiles().directory('notify-');
      await using notifications = form.make({
        path: `${folder.path}/app.sqlite`,
        clock: createClock(),
      });

      await form.refuses(() => notifications.notify(''), {
        name: 'RangeError',
        message: 'channel name cannot be empty',
      });
      // 'é' is two bytes: 32 of them are 64 bytes, 63 bytes pass.
      await form.refuses(() => notifications.notify('é'.repeat(32)), {
        name: 'RangeError',
        message: 'channel name too long',
      });
      await notifications.notify(`${'é'.repeat(31)}a`);
      await form.refuses(() => notifications.notify('jobs', 'é'.repeat(4000)), {
        name: 'RangeError',
        message: 'payload string too long',
      });
      await notifications.notify('jobs', `${'é'.repeat(3999)}a`);
      await assert.rejects(notifications.listen(''), {
        name: 'RangeError',
        message: 'channel name cannot be empty',
      });
      await assert.rejects(notifications.listen('é'.repeat(32)), {
        name: 'RangeError',
        message: 'channel name too long',
      });
    }),
  );

  test('C7, C8: the notifications of one transaction come in the order of the calls, identical ones twice, and the payload is "" when none is given', async (t) => {
    await using folder = await new TemporaryFiles().directory('notify-');
    const path = `${folder.path}/app.sqlite`;
    await using listener = await startProgram(path, { signal: t.signal });
    listener.do({ do: 'listen', channel: 'jobs' });
    await listener.printedOne((p) => p.event === 'listened');
    using database = open(path, {
      journal: new WriteAheadLog({ synchronous: 'full' }),
    });
    await using sender = new Notifications(new SqliteDatabase(database), {
      clock: createClock(),
    });

    transaction(
      database,
      () => {
        sender.notify('jobs', 'b');
        sender.notify('jobs', 'a');
        sender.notify('jobs', 'a');
        sender.notify('jobs');
      },
      { mode: 'immediate' },
    );

    assert.deepEqual(
      (await listener.heard(4)).map((n) => n.payload),
      ['b', 'a', 'a', ''],
    );
  });

  void it.each(forms, ({ name: form }) =>
    test(`${form}: C8: the notifications of two sender programs come in the order of their commits`, async (t) => {
      await using folder = await new TemporaryFiles().directory('notify-');
      const path = `${folder.path}/app.sqlite`;
      const options = { signal: t.signal, form };
      await using listener = await startProgram(path, options);
      await using a = await startProgram(path, options);
      await using b = await startProgram(path, options);
      listener.do({ do: 'listen', channel: 'jobs' });
      await listener.printedOne((p) => p.event === 'listened');
      // Stopped, the listener reads the rows of both senders in one read.
      listener.process.signal('SIGSTOP');

      for (const [program, payload] of [
        [a, 'a1'],
        [b, 'b1'],
        [a, 'a2'],
        [b, 'b2'],
      ] as const) {
        const sent = program.printed.length;
        program.do({ do: 'notify', channel: 'jobs', payloads: [payload] });
        await program.printedOne(
          (p) => p.event === 'sent' && program.printed.indexOf(p) >= sent,
        );
      }
      listener.process.signal('SIGCONT');

      assert.deepEqual(
        (await listener.heard(4)).map((n) => n.payload),
        ['a1', 'b1', 'a2', 'b2'],
      );
    }),
  );

  void it.each(forms, (form) =>
    test(`${form.name}: C9: an instance that listens hears its own notification, with the pid of this program`, async (t) => {
      await using folder = await new TemporaryFiles().directory('notify-');
      await using notifications = form.make({
        path: `${folder.path}/app.sqlite`,
        clock: createClock(),
      });
      const heard = hear(notifications);
      await notifications.listen('jobs');

      await notifications.notify('jobs', 'email');

      assert.deepEqual(await heard.count(1, { signal: t.signal }), [
        { processId: process.pid, channel: 'jobs', payload: 'email' },
      ]);
    }),
  );

  void it.each(forms, (form) =>
    test(`${form.name}: C11: dispose removes the listener row and its socket file, and a sender program then sends with no error`, async (t) => {
      await using folder = await new TemporaryFiles().directory('notify-');
      const path = `${folder.path}/app.sqlite`;
      await using sender = await startProgram(path, { signal: t.signal });
      const listener = form.make({ path, clock: createClock() });
      const heard = hear(listener);
      await listener.listen('jobs');
      const address = first(listenerAddresses(path, process.pid));
      sender.do({ do: 'notify', channel: 'jobs', payloads: ['first'] });
      await heard.count(1, { signal: t.signal });

      await listener[Symbol.asyncDispose]();

      assert.deepEqual(listenerAddresses(path, process.pid), []);
      await assert.rejects(stat(address), { code: 'ENOENT' });
      sender.do({ do: 'notify', channel: 'jobs', payloads: ['second'] });
      await sender.printedOne((p) => p.event === 'sent');
      sender.do({ do: 'notify', channel: 'jobs', payloads: ['third'] });
      await sender.printedOne(
        () => sender.printed.filter((p) => p.event === 'sent').length === 3,
      );
      assert.deepEqual(
        sender.printed.filter((p) => p.event === 'error'),
        [],
      );
    }),
  );

  void it.each(forms, ({ name: form }) =>
    test(`${form}: C12: a notification of a sender program killed before its wake comes by the backstop of a listener program`, async (t) => {
      await using folder = await new TemporaryFiles().directory('notify-');
      const path = `${folder.path}/app.sqlite`;
      await using listener = await startProgram(path, {
        signal: t.signal,
        form,
      });
      await using sender = await startProgram(path, { signal: t.signal });
      listener.do({ do: 'listen', channel: 'jobs' });
      await listener.printedOne((p) => p.event === 'listened');

      sender.do({ do: 'notify and die', channel: 'jobs', payload: 'durable' });
      assert.equal((await sender.process.ended).signal, 'SIGKILL');

      assert.deepEqual(
        (await listener.heard(1)).map((n) => n.payload),
        ['durable'],
      );
    }),
  );
});

describe('the backstop on the clock', () => {
  void it.each(forms, (form) =>
    test(`${form.name}: a sender program killed before its wake: the row comes at the next backstop of the listener`, async (t) => {
      await using folder = await new TemporaryFiles().directory('notify-');
      const path = `${folder.path}/app.sqlite`;
      const clock = createClock();
      await using listener = form.make({ path, clock });
      const heard = hear(listener);
      await listener.listen('jobs');
      await using sender = await startProgram(path, { signal: t.signal });

      sender.do({ do: 'notify and die', channel: 'jobs', payload: 'durable' });
      assert.equal((await sender.process.ended).signal, 'SIGKILL');
      await clock.tickAsync(1000);

      assert.deepEqual(
        (await heard.count(1, { signal: t.signal })).map((n) => n.payload),
        ['durable'],
      );
    }),
  );

  test('a transaction held open across an await gets its wake before the commit; the backstop finds the row', async (t) => {
    await using folder = await new TemporaryFiles().directory('notify-');
    const clock = createClock();
    using database = open(`${folder.path}/app.sqlite`, {
      journal: new WriteAheadLog({ synchronous: 'full' }),
    });
    // One instance: its own listener reads on the microtask of the wake,
    // with no socket.
    await using notifications = new Notifications(
      new SqliteDatabase(database),
      { clock: clock },
    );
    const heard = hear(notifications);
    await notifications.listen('jobs');

    database.exec('BEGIN IMMEDIATE');
    notifications.notify('jobs', 'late');
    await setImmediate();
    database.exec('COMMIT');
    await setImmediate();
    assert.deepEqual(heard.notifications, []);
    await clock.tickAsync(1000);

    assert.deepEqual(
      (await heard.count(1, { signal: t.signal })).map((n) => n.payload),
      ['late'],
    );
  });
});

describe('the socket folder', () => {
  void it.each(forms, (form) =>
    test(`${form.name}: a listener serves its socket in /tmp/zukhruf-sqlite-notify-<uid>, a folder of mode 0700, at a path of at most 70 bytes`, async () => {
      await using folder = await new TemporaryFiles().directory('notify-');
      const path = `${folder.path}/app.sqlite`;
      await using listener = form.make({ path, clock: createClock() });
      await listener.listen('jobs');

      const address = first(listenerAddresses(path, process.pid));
      const socketFolder = `/tmp/zukhruf-sqlite-notify-${String(process.getuid?.())}`;
      assert.match(address, new RegExp(`^${socketFolder}/[0-9a-f]{32}$`));
      assert.ok(Buffer.byteLength(address) <= 70);
      assert.ok((await stat(address)).isSocket());
      assert.equal((await stat(socketFolder)).mode & 0o777, 0o700);
    }),
  );
});

describe('the test program', () => {
  test('a program whose wait for ready fails is killed before the start rejects', async (t) => {
    await using folder = await new TemporaryFiles().directory('notify-');
    const path = `${folder.path}/app.sqlite`;
    const spawned: ChildProcess[] = [];
    // The wait for ready fails at once: the signal aborts at the spawn.
    const wait = new AbortController();
    // The channel is the whole process's, and the tests of this file run at
    // the same time (@zukhruf/nx ADR 0026): a spawn is this test's when it
    // comes in the async context of this test's start.
    const ownStart = new AsyncLocalStorage<true>();
    const record = (message: unknown) => {
      if (
        ownStart.getStore() === true &&
        typeof message === 'object' &&
        message !== null &&
        'process' in message &&
        message.process instanceof ChildProcess
      ) {
        spawned.push(message.process);
        wait.abort();
      }
    };
    subscribe('child_process', record);
    try {
      await assert.rejects(
        ownStart.run(true, () => startProgram(path, { signal: wait.signal })),
        { name: 'AbortError' },
      );

      assert.equal(spawned.length, 1);
      const { pid } = first(spawned);
      if (pid === undefined) throw new Error('The program has no pid');
      assert.throws(() => process.kill(pid, 0), {
        code: 'ESRCH',
      });
    } finally {
      unsubscribe('child_process', record);
      for (const child of spawned)
        if (child.exitCode === null && child.signalCode === null) {
          child.kill('SIGKILL');
          await untilAborted(once(child, 'exit'), t.signal);
        }
    }
  });
});
