import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { chmod, readFile, readdir, writeFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { describe } from 'node:test';

import { Latch, untilAborted } from '@zukhruf/async';
import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';
import { Command, ExitError, NodeCommand } from '@zukhruf/process';
import { UnavailableError } from '@zukhruf/sqlite-open';
import { waitFor } from '@zukhruf/testing/async';

import { Modes } from '../../mutex/acquire-modes/modes.ts';
import { Mutex } from '../../mutex/mutex.ts';
import { isRecord } from '../../shared/is-record.ts';
import { modesUrl, mutexUrl } from '../../testing/module-urls.ts';
import { LockFileStore } from './lock-file-store.ts';
import { TicketQueueFileStore } from './ticket-queue-file-store.ts';

const registerUrl = new URL(
  '../../testing/fenced-register.ts',
  import.meta.url,
);

const stores = [
  {
    name: 'LockFileStore',
    url: new URL('./lock-file-store.ts', import.meta.url),
    create: (directory: string) =>
      new LockFileStore(directory, { clock: globalThis, pollInterval: 10 }),
  },
  {
    name: 'TicketQueueFileStore',
    url: new URL('./ticket-queue-file-store.ts', import.meta.url),
    create: (directory: string) =>
      new TicketQueueFileStore(directory, {
        clock: globalThis,
        pollInterval: 10,
      }),
  },
] as const;

type Store = (typeof stores)[number];

const ticketQueue = stores[1];

const posixOnly =
  process.platform === 'win32'
    ? 'Windows has no zombies, no sh, and no read-only directories'
    : false;

/**
 * A caller in its own process that asks for the key, waiting as long as it
 * takes. It reports over IPC when it has one, otherwise on stdout, and holds
 * the key until told to release it.
 */
const callerSource = (store: Store, directory: string) => `
	import { Mutex } from ${JSON.stringify(mutexUrl.href)};
	import { ${store.name} } from ${JSON.stringify(store.url.href)};
	const report = (message) =>
		process.send ? process.send(message) : console.log(JSON.stringify(message));
	const release = Promise.withResolvers();
	process.on('message', (command) => command.type === 'release' && release.resolve());
	setInterval(() => {}, 1000);
	const mutex = new Mutex(new ${store.name}(${JSON.stringify(directory)}, { clock: globalThis, pollInterval: 10 }));
	report({ type: 'asking', pid: process.pid });
	try {
		await mutex.acquire('product-42', async () => {
			report({ type: 'holding', pid: process.pid });
			await release.promise;
		});
		report({ type: 'released' });
	} catch (error) {
		report({ type: 'release failed', message: String(error) });
	}
`;

/** Waits for the key until `signal` aborts. */
const takeOnce = (store: Store, directory: string, signal: AbortSignal) =>
  new Mutex(store.create(directory)).acquire(
    'product-42',
    async () => 'got it',
    { signal },
  );

const presenceFilesIn = async (directory: string) =>
  (await readdir(directory)).filter((file) => file.endsWith('.presence'));

/** Takes the key once and gives it back, which also evicts any gone caller ahead of it. */
const takeAndRelease = (store: Store, directory: string, signal: AbortSignal) =>
  new Mutex(store.create(directory)).acquire('product-42', async () => {}, {
    signal,
  });

const ticketsIn = (queue: string) => {
  try {
    return readFileSync(queue, 'utf8').split('\n').length - 1;
  } catch {
    return 0;
  }
};

void test.each(stores, (store) => {
  describe(`${store.name}: a caller that is gone`, () => {
    test(
      'a waiter gets the key of a holder that died but was never reaped',
      { skip: posixOnly },
      async (t) => {
        // Arrange: the shell starts the holder and then becomes `sleep`, which
        // never reaps it, so the killed holder stays a zombie that still
        // answers kill(pid, 0). Platform setup that no operation exposes.
        await using directory = await new TemporaryFiles().directory(
          'mutex-test-',
        );
        await using shell = await new Command(
          '/bin/sh',
          [
            '-c',
            `"${process.execPath}" --input-type=module --eval "$SOURCE" & exec sleep 1000`,
          ],
          {
            env: {
              ...process.env,
              SOURCE: callerSource(store, directory.path),
            },
            clock: globalThis,
          },
        ).start({ stdin: 'ignore', stderr: 'inherit', signal: t.signal });
        let holder: { pid: number } | undefined;
        for await (const line of shell.lines()) {
          const message: unknown = JSON.parse(line);
          if (
            isRecord(message) &&
            message.type === 'holding' &&
            typeof message.pid === 'number'
          ) {
            holder = { pid: message.pid };
            break;
          }
        }
        assert.ok(holder, 'The holder must take the key');
        const { pid } = holder;
        process.kill(pid, 'SIGKILL');
        await waitFor(
          async () => {
            const ps = await new Command(
              'ps',
              ['-o', 'stat=', '-p', String(pid)],
              { env: process.env, clock: globalThis },
            ).run({ signal: t.signal });
            if (ps.exitCode !== 0) throw new ExitError('ps', ps);
            assert.ok(
              ps.stdout.startsWith('Z'),
              'The killed holder must stay a zombie',
            );
          },
          { signal: t.signal },
        );

        // Act
        const result = await takeOnce(store, directory.path, t.signal);

        // Assert: a zombie runs no code, so its key is free.
        assert.equal(result, 'got it');
      },
    );

    test(
      'a holder whose release cannot remove its record frees the key anyway',
      { skip: posixOnly },
      async (t) => {
        // Arrange: a holder in another process holds the key, then the
        // directory turns read-only, so its release cannot remove the record.
        await using directory = await new TemporaryFiles().directory(
          'mutex-test-',
        );
        await using holder = await new NodeCommand(
          callerSource(store, directory.path),
          { name: 'holder', env: process.env, clock: globalThis },
        ).start({ ready: { message: 'holding' }, signal: t.signal });
        await chmod(directory.path, 0o555);
        try {
          // Act
          holder.send({ type: 'release' });
          await holder.next(
            ({ type }) => type === 'release failed' || type === 'released',
            { signal: t.signal },
          );
          assert.ok(
            holder.messages.some(
              (message) => message.type === 'release failed',
            ),
            'The release must fail while the directory is read-only',
          );
        } finally {
          await chmod(directory.path, 0o755);
        }

        // Assert: the holder's process lives on, but it holds nothing any more.
        const result = await takeOnce(store, directory.path, t.signal);
        assert.equal(result, 'got it');
      },
    );

    test('a lock record without a presence file fails the acquire with both file names', async (t) => {
      // Arrange: an older version wrote the record, naming this live
      // process, and keeps no presence file. Platform setup that no
      // operation of this version exposes.
      await using directory = await new TemporaryFiles().directory(
        'mutex-test-',
      );
      const id = randomUUID();
      const record = join(directory.path, 'product-42.lock');
      await writeFile(
        record,
        `${JSON.stringify({ pid: process.pid, host: hostname(), id })}\n`,
      );

      // Act
      const acquiring = new Mutex(store.create(directory.path)).acquire(
        'product-42',
        async () => {},
        { signal: t.signal },
      );

      // Assert: the waiter names what is in the way instead of guessing,
      // and leaves the record of the caller it cannot judge in place.
      await assert.rejects(acquiring, (error: unknown) => {
        assert.ok(Error.isError(error), String(error));
        assert.match(error.message, /older version/);
        // The message quotes the path as JSON, which doubles each Windows backslash.
        assert.ok(
          error.message.includes(JSON.stringify(record)),
          error.message,
        );
        assert.ok(error.message.includes(`${id}.presence`), error.message);
        return true;
      });
      assert.ok(
        (await readFile(record, 'utf8')).includes(id),
        'The record of a caller that may still run must not be evicted',
      );
    });
  });

  describe(`${store.name}: presence files`, () => {
    test('a released key leaves no presence file', async () => {
      // Arrange
      await using directory = await new TemporaryFiles().directory(
        'mutex-test-',
      );

      // Act
      const whileHeld = await new Mutex(store.create(directory.path)).acquire(
        'product-42',
        () => presenceFilesIn(directory.path),
      );

      // Assert: one presence file while the key is held, none after.
      assert.equal(whileHeld.length, 1, `While held: ${whileHeld.join(', ')}`);
      assert.deepEqual(await presenceFilesIn(directory.path), []);
    });

    test('a holder that was killed leaves no presence file once a waiter takes its key', async (t) => {
      // Arrange
      await using directory = await new TemporaryFiles().directory(
        'mutex-test-',
      );
      await using holder = await new NodeCommand(
        callerSource(store, directory.path),
        { name: 'holder', env: process.env, clock: globalThis },
      ).start({ ready: { message: 'holding' }, signal: t.signal });
      assert.equal((await presenceFilesIn(directory.path)).length, 1);
      holder.process.signal('SIGKILL');
      await holder.process.ended;

      // Act
      await takeAndRelease(store, directory.path, t.signal);

      // Assert
      assert.deepEqual(await presenceFilesIn(directory.path), []);
    });

    test('callers that ask for a free key at the same moment leave one holder and no presence file', async (t) => {
      // Arrange: twenty callers in this process skip the key if it is busy.
      await using directory = await new TemporaryFiles().directory(
        'mutex-test-',
      );
      const mutex = new Mutex(store.create(directory.path));
      const everyCallerKnows = new Latch();
      let undecided = 20;
      const decided = () => {
        if (--undecided === 0) everyCallerKnows.open();
      };

      // Act: all of them ask at once, and the winner holds the key until every other caller has its answer.
      const results = await Promise.all(
        Array.from({ length: undecided }, async () => {
          const result = await mutex.acquire(
            'product-42',
            async () => {
              decided();
              await untilAborted(everyCallerKnows.wait(), t.signal);
            },
            { mode: Modes.skipIfBusy() },
          );
          if (!result.acquired) decided();
          return result;
        }),
      );
      await takeAndRelease(store, directory.path, t.signal);

      // Assert: one caller held the key, and every caller that lost left nothing behind.
      assert.equal(results.filter((result) => result.acquired).length, 1);
      assert.deepEqual(await presenceFilesIn(directory.path), []);
    });

    test(
      'a presence file that cannot be read fails the acquire instead of passing for missing',
      { skip: posixOnly },
      async (t) => {
        // Arrange: a live holder whose presence file nobody else may read.
        await using directory = await new TemporaryFiles().directory(
          'mutex-test-',
        );
        await using _holder = await new NodeCommand(
          callerSource(store, directory.path),
          { name: 'holder', env: process.env, clock: globalThis },
        ).start({ ready: { message: 'holding' }, signal: t.signal });
        const [presence] = await presenceFilesIn(directory.path);
        if (presence === undefined) {
          throw new Error('The holder must keep a presence file');
        }
        await chmod(join(directory.path, presence), 0o000);

        // Act
        const acquiring = takeOnce(store, directory.path, t.signal);

        // Assert: the fault surfaces as it is, not as a record without a presence.
        await assert.rejects(acquiring, (error: unknown) => {
          assert.ok(error instanceof UnavailableError, String(error));
          assert.ok(Error.isError(error.cause));
          assert.match(error.cause.message, /unable to open/);
          assert.doesNotMatch(error.message, /no presence file/);
          return true;
        });
      },
    );
  });

  return test(`${store.name}: busy processes that wait, skip and give up never hold the key together`, async (t) => {
    // Arrange: each process takes the key 30 times, in turn waiting,
    // skipping at once, and giving up after 5 ms.
    await using directory = await new TemporaryFiles().directory('mutex-test-');
    const journal = join(directory.path, 'journal.log');
    const source = `
        import { appendFileSync } from 'node:fs';
        import { Mutex } from ${JSON.stringify(mutexUrl.href)};
        import { Modes } from ${JSON.stringify(modesUrl.href)};
        import { FencedRegister } from ${JSON.stringify(registerUrl.href)};
        import { ${store.name} } from ${JSON.stringify(store.url.href)};
        const name = process.argv[1];
        const directory = ${JSON.stringify(directory.path)};
        const mutex = new Mutex(new ${store.name}(directory, { clock: globalThis, pollInterval: 5 }));
        // Opened inside the task, so the key serializes every write to the register, its creation too.
        let register;
        const modes = [Modes.wait(), Modes.skipIfBusy(), Modes.skipIfBusy({ waitAtMost: 5, clock: globalThis })];
        let stale = 0;
        try {
          for (let round = 0; round < 30; round++) {
            await mutex.acquire('product-42', async (lease) => {
              appendFileSync(${JSON.stringify(journal)}, name + ':enter\\n');
              register ??= new FencedRegister(directory + '/register.db');
              if (register.write(lease.token) === 'stale') stale++;
              // Not a wait for a fact: the turn lets a second holder, if the lock lets one in, write between enter and leave.
              await new Promise((resolve) => setTimeout(resolve, 1));
              appendFileSync(${JSON.stringify(journal)}, name + ':leave\\n');
            }, { mode: modes[round % modes.length] });
          }
          process.send({ type: 'done', stale });
        } catch (error) {
          process.send({ type: 'failed', message: String(error && error.stack || error) });
        }
      `;
    const workers = await Promise.all(
      ['a', 'b', 'c', 'd'].map((name) =>
        new NodeCommand(source, {
          name,
          env: process.env,
          clock: globalThis,
        }).start({ signal: t.signal }),
      ),
    );
    try {
      // Act
      // Every process must finish its rounds.
      await Promise.all(
        workers.map((w) =>
          w.next(({ type }) => type === 'done' || type === 'failed', {
            signal: t.signal,
          }),
        ),
      ).catch((error: unknown) => {
        throw new Error(workers.map((w) => w.process.stderrTail()).join(''), {
          cause: error,
        });
      });

      // Assert: no caller failed, no write was fenced off, and no two callers were inside at once.
      assert.deepEqual(
        workers
          .map(
            (w) =>
              w.messages.find((message) => message.type === 'failed')?.message,
          )
          .filter(Boolean),
        [],
      );
      assert.deepEqual(
        workers.map(
          (w) => w.messages.find((message) => message.type === 'done')?.stale,
        ),
        [0, 0, 0, 0],
      );
      const lines = (await readFile(journal, 'utf8')).trim().split('\n');
      const callers = lines
        .filter((_, index) => index % 2 === 0)
        .map((line) => line.replace(/:.*$/, ''));
      assert.deepEqual(
        lines,
        callers.flatMap((who) => [`${who}:enter`, `${who}:leave`]),
        'Two callers held the key at once',
      );
    } finally {
      for (const worker of workers) await worker[Symbol.asyncDispose]();
    }
  });
});

describe('TicketQueueFileStore: presence files of waiters', () => {
  const queueIn = (directory: string) => join(directory, 'product-42.lock');

  test('a waiter that was killed in line leaves no presence file once the key moves past it', async (t) => {
    // Arrange: a waiter lines up behind a holder and is killed there.
    await using directory = await new TemporaryFiles().directory('mutex-test-');
    await using holder = await new NodeCommand(
      callerSource(ticketQueue, directory.path),
      { name: 'holder', env: process.env, clock: globalThis },
    ).start({ ready: { message: 'holding' }, signal: t.signal });
    await using waiter = await new NodeCommand(
      callerSource(ticketQueue, directory.path),
      { name: 'waiter', env: process.env, clock: globalThis },
    ).start({ signal: t.signal });
    await waitFor(
      () =>
        assert.equal(
          ticketsIn(queueIn(directory.path)),
          2,
          'The waiter must be in line',
        ),
      { signal: t.signal },
    );
    assert.equal((await presenceFilesIn(directory.path)).length, 2);
    waiter.process.signal('SIGKILL');
    await waiter.process.ended;
    holder.send({ type: 'release' });
    await holder.next('released', { signal: t.signal });

    // Act
    await takeAndRelease(ticketQueue, directory.path, t.signal);

    // Assert
    assert.deepEqual(await presenceFilesIn(directory.path), []);
  });

  void test.each(
    [
      [
        'gives up',
        (mutex: Mutex) =>
          mutex.acquire('product-42', async () => {}, {
            mode: Modes.skipIfBusy({ waitAtMost: 50, clock: globalThis }),
          }),
      ],
      [
        'cancels',
        async (mutex: Mutex, linedUp: () => Promise<void>) => {
          // A cancelled call rejects at once, while its lock store may still be
          // lining it up: cancel only once the waiter is in the queue.
          const cancel = new AbortController();
          const waiting = mutex
            .acquire('product-42', async () => {}, { signal: cancel.signal })
            .catch((error: unknown) => error);
          await linedUp();
          cancel.abort();
          return waiting;
        },
      ],
    ] as const,
    ([ending, endWait]) =>
      test(`a waiter that ${ending} leaves its ticket for an evicter, and no presence file once the key moves past it`, async (t) => {
        // Arrange: a waiter lines up behind a holder and ends its wait.
        await using directory = await new TemporaryFiles().directory(
          'mutex-test-',
        );
        await using holder = await new NodeCommand(
          callerSource(ticketQueue, directory.path),
          { name: 'holder', env: process.env, clock: globalThis },
        ).start({ ready: { message: 'holding' }, signal: t.signal });
        await endWait(new Mutex(ticketQueue.create(directory.path)), () =>
          waitFor(
            () =>
              assert.equal(
                ticketsIn(queueIn(directory.path)),
                2,
                `The waiter must line up behind the holder.\n${holder.process.stderrTail()}`,
              ),
            { signal: t.signal },
          ),
        );
        assert.equal(ticketsIn(queueIn(directory.path)), 2);
        assert.equal((await presenceFilesIn(directory.path)).length, 2);
        holder.send({ type: 'release' });
        await holder.next('released', { signal: t.signal });

        // Act
        await takeAndRelease(ticketQueue, directory.path, t.signal);

        // Assert
        assert.deepEqual(await presenceFilesIn(directory.path), []);
      }),
  );
});

test('TicketQueueFileStore: a skip gets a key whose queue holds only callers that are gone', async (t) => {
  // Arrange: a holder and two waiters line up, then all three die.
  await using directory = await new TemporaryFiles().directory('mutex-test-');
  const queue = join(directory.path, 'product-42.lock');
  await using holder = await new NodeCommand(
    callerSource(ticketQueue, directory.path),
    { name: 'holder', env: process.env, clock: globalThis },
  ).start({ ready: { message: 'holding' }, signal: t.signal });
  await using first = await new NodeCommand(
    callerSource(ticketQueue, directory.path),
    { name: 'first', env: process.env, clock: globalThis },
  ).start({ signal: t.signal });
  await using second = await new NodeCommand(
    callerSource(ticketQueue, directory.path),
    { name: 'second', env: process.env, clock: globalThis },
  ).start({ signal: t.signal });
  await waitFor(
    () => assert.equal(ticketsIn(queue), 3, 'Both waiters must be in line'),
    { signal: t.signal },
  );
  for (const caller of [holder, first, second]) {
    caller.process.signal('SIGKILL');
    await caller.process.ended;
  }

  // Act
  const result = await new Mutex(ticketQueue.create(directory.path)).acquire(
    'product-42',
    async () => 'got it',
    { mode: Modes.skipIfBusy() },
  );

  // Assert: nobody who is still running wants the key.
  assert.deepEqual(result, { acquired: true, value: 'got it' });
});
