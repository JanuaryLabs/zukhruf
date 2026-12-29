import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { describe } from 'node:test';

import { Latch } from '@zukhruf/async';
import { CounterTokenSource } from '@zukhruf/fencing';
import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';

import { Mutex } from '../../mutex/mutex.ts';
import { SqliteStore } from '../sqlite/sqlite-store.ts';
import { LockFileStore } from './lock-file-store.ts';
import { TicketQueueFileStore } from './ticket-queue-file-store.ts';

/**
 * Starts another program that opens `path` with no sharing, as a virus scanner
 * can, and keeps it open for `moment` milliseconds: a moment timed by this
 * process would also count the time that each process takes to answer the
 * other, which a busy runner stretches past the second that a refusal may
 * last. The program tells the clock time at which it
 * opened the file and at which it let go.
 * A PowerShell loads each call the first time it makes it, and the first
 * PowerShell of a run loads slowly, so the program makes each call of the hold
 * once before it opens the file. The first PowerShell of a run can also take
 * most of a test's time limit to start on a busy Windows runner, so these
 * tests keep the suite's limit.
 */
async function holdOpen(path: string, moment: number) {
  const quoted = path.replaceAll("'", "''");
  const now = '[DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()';
  const script = [
    '$warm = [System.IO.Path]::GetTempFileName()',
    `[System.IO.File]::Open($warm, 'Open', 'Read', 'None').Close()`,
    '[System.IO.File]::Delete($warm)',
    '[System.Threading.Thread]::Sleep(0)',
    `[Console]::Out.WriteLine('ready ' + ${now})`,
    '[void][Console]::In.ReadLine()',
    `$file = [System.IO.File]::Open('${quoted}', 'Open', 'Read', 'None')`,
    `[Console]::Out.WriteLine('open ' + ${now})`,
    `[System.Threading.Thread]::Sleep(${moment})`,
    '$file.Close()',
    `[Console]::Out.WriteLine('closed ' + ${now})`,
  ].join('; ');
  const child = spawn(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', script],
    { stdio: ['pipe', 'pipe', 'inherit'] },
  );
  const exited = once(child, 'exit');
  const lines = createInterface({ input: child.stdout })[
    Symbol.asyncIterator
  ]();
  const reported = async (event: 'ready' | 'open' | 'closed') => {
    const { value } = await lines.next();
    const [said, time] = String(value).split(' ');
    assert.equal(said, event, `PowerShell must report ${event} for ${path}`);
    return Number(time);
  };
  await reported('ready');
  child.stdin.write('\n');
  const openedAt = await reported('open');
  // The program reads nothing more, and an input at its end lets it exit.
  child.stdin.end();
  return {
    openedAt,
    /** Waits until the program let go of the file; resolves the time at which it did. */
    close: async () => {
      const closedAt = await reported('closed');
      await exited;
      return closedAt;
    },
    [Symbol.asyncDispose]: async () => {
      if (child.exitCode === null) child.kill();
      await exited;
    },
  };
}

/**
 * Each file lock store with the longest key it held before keys of any length
 * were possible. SqliteStore keeps its tokens in memory here, so its own file
 * sets the limit, not the token file.
 */
const namedStores = [
  {
    name: 'LockFileStore',
    open: (directory: string) =>
      new LockFileStore(directory, { clock: globalThis }),
    longest: 204,
  },
  {
    name: 'TicketQueueFileStore',
    open: (directory: string) =>
      new TicketQueueFileStore(directory, { clock: globalThis }),
    longest: 204,
  },
  {
    name: 'SqliteStore with tokens in memory',
    open: (directory: string) =>
      new SqliteStore(directory, {
        clock: globalThis,
        tokens: new CounterTokenSource(),
      }),
    longest: 242,
  },
];

describe('Lock file names', () => {
  test('LockFileStore keeps the file name that earlier versions gave a key', async () => {
    // Arrange: processes of an earlier version may use the same directory.
    await using directory = await new TemporaryFiles().directory('mutex-test-');
    const mutex = new Mutex(
      new LockFileStore(directory.path, { clock: globalThis }),
    );

    // Act: list the directory while the key is held.
    const files = await mutex.acquire('orders/حساب.v2', () =>
      readdir(directory.path),
    );

    // Assert: the files have the names that the earlier version uses, so both versions share the lock.
    const name = 'orders%2F%D8%AD%D8%B3%D8%A7%D8%A8%2Ev2';
    assert.ok(
      files.includes(`${name}.lock`),
      `The lock file must be ${name}.lock, got ${files.join(', ')}`,
    );
    assert.ok(
      files.includes(`${name}.fence`),
      `The token file must be ${name}.fence, got ${files.join(', ')}`,
    );
    assert.ok(
      files.some(
        (file) =>
          file.startsWith(`${name}.lock.`) && file.endsWith('.presence'),
      ),
      `The presence file must be named after ${name}.lock, got ${files.join(', ')}`,
    );
  });

  void test.each(namedStores, (store) =>
    test(`${store.name} holds a key one character longer than the longest key that earlier versions held`, async () => {
      // Arrange
      await using directory = await new TemporaryFiles().directory(
        'mutex-test-',
      );
      const mutex = new Mutex(store.open(directory.path));

      // Act
      const result = await mutex.acquire(
        'k'.repeat(store.longest + 1),
        async () => 'held',
      );

      // Assert
      assert.equal(result, 'held');
    }),
  );
});

describe('LockFileStore on Windows', () => {
  test(
    'a lock file that another program holds open for a moment fails neither the release nor the next waiter',
    {
      skip:
        process.platform === 'win32'
          ? false
          : 'Only Windows refuses a file that another program holds open with no sharing',
    },
    async () => {
      // Arrange: a holder, a waiter, and another program that holds the lock file open with no sharing.
      await using directory = await new TemporaryFiles().directory(
        'mutex-test-',
      );
      const mutex = new Mutex(
        new LockFileStore(directory.path, { clock: globalThis }),
      );
      const entered = new Latch();
      const finish = new Latch();
      const holder = mutex.acquire('report-daily', async () => {
        entered.open();
        await finish.wait();
      });
      await entered.wait();
      const waiter = mutex.acquire('report-daily', async () => 'next');
      // Settled from the start, so a failure is reported with the times below.
      const outcomes = Promise.allSettled([holder, waiter]);
      // Half of the second that `patiently` waits out, so the holder releases inside the moment.
      await using scanner = await holdOpen(
        join(directory.path, 'report-daily.lock'),
        500,
      );

      // Act: the holder releases while the other program holds the file, which then lets it go.
      const releasedAt = Date.now();
      finish.open();
      const closedAt = await scanner.close();

      // Assert: the release met the refusal, and neither the release nor the waiter failed.
      const times = `The other program held the file for ${closedAt - scanner.openedAt} ms, and the holder released ${releasedAt - scanner.openedAt} ms after the open`;
      assert.ok(
        releasedAt < closedAt,
        `${times}, so the release met no refusal`,
      );
      assert.deepEqual(
        await outcomes,
        [
          { status: 'fulfilled', value: undefined },
          { status: 'fulfilled', value: 'next' },
        ],
        `${times}. The release and the waiter must wait out the other program, not fail`,
      );
    },
  );
});

describe('LockFileStore damaged lock file', () => {
  test('a damaged lock file makes every call reject with a SyntaxError and stays as it is', async (t) => {
    // Arrange: a power loss in the middle of a write can leave such a file; no operation writes one.
    await using directory = await new TemporaryFiles().directory('mutex-test-');
    const store = new LockFileStore(directory.path, {
      clock: globalThis,
      pollInterval: 10,
    });
    const lockFile = join(directory.path, 'report-daily.lock');
    const damaged = 'garbage';
    await writeFile(lockFile, damaged);

    // Act
    const calls = await Promise.allSettled([
      store.acquire('report-daily', {
        signal: t.signal,
      }),
      store.tryAcquire('report-daily'),
      store.isHeld('report-daily'),
    ]);

    // Assert: nobody can tell who holds the key, so it stays blocked, loudly, and the file is kept for a person to read.
    assert.deepEqual(
      calls.map((call): unknown =>
        call.status === 'rejected' && Error.isError(call.reason)
          ? call.reason.constructor
          : call,
      ),
      [SyntaxError, SyntaxError, SyntaxError],
      'acquire, tryAcquire and isHeld must each reject with a SyntaxError',
    );
    assert.equal(await readFile(lockFile, 'utf8'), damaged);
  });
});
