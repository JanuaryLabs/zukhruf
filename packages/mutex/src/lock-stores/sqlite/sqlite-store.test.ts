import assert from 'node:assert/strict';
import { type Stats, fstatSync, readdirSync, statSync } from 'node:fs';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe } from 'node:test';

import { TemporaryFiles, isErrno } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';
import { NodeCommand } from '@zukhruf/process';

import { Modes } from '../../mutex/acquire-modes/modes.ts';
import { Mutex } from '../../mutex/mutex.ts';
import { isRecord } from '../../shared/is-record.ts';
import { hold } from '../../testing/hold.ts';
import { mutexUrl } from '../../testing/module-urls.ts';
import { SqliteStore } from './sqlite-store.ts';

const posixOnly =
  process.platform === 'win32' ? 'Windows has no read-only directories' : false;

const storeUrl = new URL('./sqlite-store.ts', import.meta.url);

/** How many times this process has a file of `directory` open. The tests beside a test open files of their own. */
const openFilesIn = (directory: string) => {
  const identity = (stats: Stats) => `${stats.dev}:${stats.ino}`;
  const files = new Set(
    readdirSync(directory)
      .map((name) => statSync(join(directory, name), { throwIfNoEntry: false }))
      .filter((stats) => stats !== undefined)
      .map(identity),
  );
  return readdirSync('/dev/fd').filter((descriptor) => {
    try {
      return files.has(identity(fstatSync(Number(descriptor))));
    } catch (error) {
      // The descriptor that read the list is closed again.
      if (isErrno(error, 'EBADF')) return false;
      throw error;
    }
  }).length;
};

describe('SqliteStore', () => {
  test(
    'many callers that wait in one process do not each keep a database file open',
    {
      skip:
        process.platform === 'win32'
          ? 'Windows has no /dev/fd to count open files'
          : false,
    },
    async (t) => {
      // Arrange
      await using directory = await new TemporaryFiles().directory(
        'mutex-test-',
      );
      const mutex = new Mutex(
        new SqliteStore(directory.path, {
          clock: globalThis,
          pollInterval: 10,
        }),
      );
      const { release } = await hold(mutex, 'report:daily');
      const before = openFilesIn(directory.path);

      // Act: fifty callers wait for the held key.
      const waiters = Array.from({ length: 50 }, () =>
        mutex.acquire('report:daily', async () => {}),
      );
      // A caller that asked after them opened the file of a free key and had its turn, so they had the time to open theirs.
      await mutex.acquire('report:weekly', async () => {}, {
        signal: t.signal,
      });
      const whileWaiting = openFilesIn(directory.path);
      await release();
      await Promise.all(waiters);

      // Assert
      assert.ok(
        whileWaiting - before <= 2,
        `Fifty waiters opened ${whileWaiting - before} more files; they must share one database connection`,
      );
    },
  );

  test('callers in one process get the key in the order they asked for it', async (t) => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('mutex-test-');
    const mutex = new Mutex(
      new SqliteStore(directory.path, {
        clock: globalThis,
        pollInterval: 10,
      }),
    );
    const { release } = await hold(mutex, 'report:daily');
    const order: number[] = [];

    // Act
    const waiters = [0, 1, 2, 3, 4].map((index) =>
      mutex.acquire('report:daily', async () => {
        order.push(index);
      }),
    );
    // A caller that asked after them had its turn on a free key, so each of them had the time to try for the held one.
    await mutex.acquire('report:weekly', async () => {}, { signal: t.signal });
    await release();
    await Promise.all(waiters);

    // Assert
    assert.deepEqual(order, [0, 1, 2, 3, 4]);
  });
});

describe('SqliteStore holder record', () => {
  // Text that is not JSON, or JSON that names no caller.
  void test.each(['garbage', '{"pid":1}'], (damaged) =>
    test(`a holder record that holds ${damaged} names nobody, and the next holder writes its own`, async () => {
      // Arrange: a power loss in the middle of a write can leave such a record; no operation writes one.
      await using directory = await new TemporaryFiles().directory(
        'mutex-test-',
      );
      const mutex = new Mutex(
        new SqliteStore(directory.path, { clock: globalThis }),
      );
      const folder = join(directory.path, 'report%3Adaily.lock.holder');
      const record = join(folder, 'caller');
      await mkdir(folder);
      await writeFile(record, damaged);

      // Act
      const heldBefore = await mutex.isHeld('report:daily');
      const { release } = await hold(mutex, 'report:daily');
      const heldWhileHolding = await mutex.isHeld('report:daily');
      const recordWhileHolding = await readFile(record, 'utf8');
      await release();

      // Assert
      assert.equal(heldBefore, false, 'A damaged record must name nobody');
      assert.notEqual(
        recordWhileHolding,
        damaged,
        'The holder must write its record where the damaged one was',
      );
      assert.equal(
        heldWhileHolding,
        true,
        'The holder must replace the damaged record with its own',
      );
    }),
  );

  test('a holder that was killed leaves no file once the next holder took the key and let it go', async (t) => {
    // Arrange: a holder process dies while it holds the key.
    await using directory = await new TemporaryFiles().directory('mutex-test-');
    // The holder must enter its task.
    await using holder = await new NodeCommand(
      `
				import { Mutex } from ${JSON.stringify(mutexUrl.href)};
				import { SqliteStore } from ${JSON.stringify(storeUrl.href)};
				const mutex = new Mutex(new SqliteStore(${JSON.stringify(directory.path)}, { clock: globalThis }));
				setInterval(() => {}, 1000);
				await mutex.acquire('report:daily', async () => {
					process.send({ type: 'entered' });
					await new Promise(() => {});
				});
			`,
      { name: 'holder', env: process.env, clock: globalThis },
    ).start({ ready: { message: 'entered' }, signal: t.signal });
    holder.process.signal('SIGKILL');
    await holder.process.ended;
    const mutex = new Mutex(
      new SqliteStore(directory.path, { clock: globalThis }),
    );

    // Act
    await mutex.acquire('report:daily', async () => {});

    // Assert: the files of the killed holder do not pile up, one set for each crash.
    assert.deepEqual(
      readdirSync(join(directory.path, 'report%3Adaily.lock.holder')),
      [],
    );
  });

  test(
    'a release that cannot remove the holder record rejects with its name, and the key is free',
    { skip: posixOnly },
    async () => {
      // Arrange: the holder folder turns read-only while the task holds the key, so the release cannot remove the record.
      await using directory = await new TemporaryFiles().directory(
        'mutex-test-',
      );
      const mutex = new Mutex(
        new SqliteStore(directory.path, { clock: globalThis }),
      );
      const folder = join(directory.path, 'report%3Adaily.lock.holder');

      // Act
      let release: unknown;
      try {
        release = await mutex
          .acquire('report:daily', () => chmod(folder, 0o555))
          .then(
            () => 'released',
            (error: unknown) => error,
          );
      } finally {
        await chmod(folder, 0o755);
      }
      const held = await mutex.isHeld('report:daily');
      const next = await mutex.acquire('report:daily', async () => 'got it', {
        mode: Modes.skipIfBusy(),
      });

      // Assert
      assert.ok(
        isRecord(release) &&
          typeof release.path === 'string' &&
          release.path.endsWith('caller'),
        `The release must fail and name the record, got ${String(release)}`,
      );
      assert.equal(held, false, 'The key must read as free');
      assert.deepEqual(
        next,
        { acquired: true, value: 'got it' },
        'The next caller in this process must get the key',
      );
    },
  );
});
