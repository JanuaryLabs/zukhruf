import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmod, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { text } from 'node:stream/consumers';
import { describe, test } from 'node:test';
import { setImmediate } from 'node:timers/promises';

import {
  DeniedError,
  UnavailableError,
  UnchangedJournal,
  open,
} from '@zukhruf/sqlite-open';

import { FileLock } from './file-lock.ts';
import { TemporaryFiles } from './temporary-files.ts';

const fileLockUrl = new URL('./file-lock.ts', import.meta.url);

const importFileLock = `import { FileLock } from ${JSON.stringify(fileLockUrl.href)};`;

/** A holder that keeps its handle referenced, as a holder that uses it does. */
const keepsHandle = (path: string) => `
  ${importFileLock}
  const lock = FileLock.open(${JSON.stringify(path)});
  if (!lock.tryLock()) throw new Error('The holder must get the lock');
  setInterval(() => lock, 1000);
  console.log('holding');
`;

/**
 * A holder as published versions of the packages hold their lock files: a
 * plain exclusive transaction with the default journal.
 */
const holdsPublishedTransaction = (path: string) => `
  import { DatabaseSync } from 'node:sqlite';
  const database = new DatabaseSync(${JSON.stringify(path)});
  database.exec('BEGIN EXCLUSIVE');
  setInterval(() => database, 1000);
  console.log('holding');
`;

/** A holder that drops its only reference to the handle, and then collects garbage. */
const dropsHandle = (path: string) => `
  ${importFileLock}
  (() => {
    const lock = FileLock.open(${JSON.stringify(path)});
    if (!lock.tryLock()) throw new Error('The holder must get the lock');
  })();
  gc();
  await new Promise((resolve) => setTimeout(resolve, 0));
  gc();
  setInterval(() => {}, 1000);
  console.log('holding');
`;

/**
 * Starts a process that runs `source` and stays until it is killed. Resolves
 * once the process says that it holds the lock. `gc` is exposed to it.
 */
async function startHolder(source: string) {
  const holder = spawn(
    process.execPath,
    ['--expose-gc', '--input-type=module', '--eval', source],
    { stdio: ['ignore', 'pipe', 'inherit'] },
  );
  const exited: Promise<unknown[]> = once(holder, 'exit');
  const printed: unknown[] = await Promise.race([
    once(createInterface({ input: holder.stdout }), 'line'),
    exited.then(([code]) => {
      throw new Error(
        `The holder exited with ${String(code)} before it held the lock`,
      );
    }),
  ]);
  const [line] = printed;
  assert.equal(line, 'holding');
  return {
    exited,
    kill: () => holder.kill('SIGKILL'),
  };
}

/**
 * Opens the file in a new process, tries the lock once, and exits. Only
 * another process sees a lock that the kernel dropped: in this process,
 * SQLite's own bookkeeping refuses a second handle either way.
 */
async function tryLockInAnotherProcess(path: string): Promise<boolean> {
  const contender = spawn(
    process.execPath,
    [
      '--input-type=module',
      '--eval',
      `
        ${importFileLock}
        const lock = FileLock.open(${JSON.stringify(path)});
        console.log(lock.tryLock() ? 'locked' : 'refused');
      `,
    ],
    { stdio: ['ignore', 'pipe', 'inherit'] },
  );
  const closed: Promise<unknown[]> = once(contender, 'close');
  const [output, [code]] = await Promise.all([text(contender.stdout), closed]);
  assert.equal(code, 0, 'The other process must exit cleanly');
  assert.match(output, /^(locked|refused)\n$/);
  return output === 'locked\n';
}

/**
 * Starts a process that opens the lock at `path` and does what `ask` says, one
 * message at a time. Disposing it kills it.
 */
async function startContender(path: string) {
  const contender = spawn(
    process.execPath,
    [
      '--input-type=module',
      '--eval',
      `
        ${importFileLock}
        const lock = FileLock.open(${JSON.stringify(path)});
        const answers = {
          tryLockAt(instant) {
            while (Date.now() < instant);
            return lock.tryLock();
          },
          unlock: () => lock.unlock() ?? 'unlocked',
          check: () => FileLock.check(${JSON.stringify(path)}),
        };
        process.on('message', ([name, argument]) => process.send(answers[name](argument)));
        process.send('ready');
      `,
    ],
    { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] },
  );
  const exited: Promise<unknown[]> = once(contender, 'exit');
  const answer = async (): Promise<unknown> => {
    const messages: unknown[] = await Promise.race([
      once(contender, 'message'),
      exited.then(([code]) => {
        throw new Error(`The contender exited with ${String(code)}`);
      }),
    ]);
    return messages[0];
  };
  const ask = async (name: string, argument?: number): Promise<unknown> => {
    const answered = answer();
    contender.send([name, argument]);
    return await answered;
  };
  assert.equal(await answer(), 'ready');
  return {
    tryLockAt: async (instant: number) =>
      (await ask('tryLockAt', instant)) === true,
    check: () => ask('check'),
    unlock: () => ask('unlock'),
    async [Symbol.asyncDispose]() {
      contender.kill('SIGKILL');
      await exited;
    },
  };
}

/**
 * Starts a process that reads the file at `path` as a check does, and keeps
 * each read open for as long as `read` says. No operation of `FileLock` holds a
 * check open, so it reads through `node:sqlite`. `read` resolves with the
 * instant at which the read ends, once the read holds the file. Disposing it
 * kills the process, which ends its read.
 */
function startReader(path: string) {
  const reader = spawn(
    process.execPath,
    [
      '--input-type=module',
      '--eval',
      `
        import { DatabaseSync } from 'node:sqlite';
        const database = new DatabaseSync(${JSON.stringify(path)}, { readOnly: true });
        process.on('message', (milliseconds) => {
          database.exec('BEGIN');
          database.prepare('SELECT count(*) FROM sqlite_schema').get();
          const end = Date.now() + milliseconds;
          process.send(end);
          while (Date.now() < end);
          database.exec('ROLLBACK');
        });
      `,
    ],
    { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] },
  );
  const exited: Promise<unknown[]> = once(reader, 'exit');
  return {
    async read(milliseconds: number): Promise<number> {
      const reading: Promise<unknown[]> = once(reader, 'message');
      reader.send(milliseconds);
      const [end] = await reading;
      return Number(end);
    },
    async [Symbol.asyncDispose]() {
      reader.kill('SIGKILL');
      await exited;
    },
  };
}

/**
 * Starts a process that checks the lock at `path` again and again without a
 * pause. Resolves after its first check. Disposing it kills it.
 */
async function startNonstopChecker(path: string) {
  const checker = spawn(
    process.execPath,
    [
      '--input-type=module',
      '--eval',
      `
        ${importFileLock}
        const checkManyTimes = () => {
          for (let i = 0; i < 100; i++) FileLock.check(${JSON.stringify(path)});
          if (process.connected) setImmediate(checkManyTimes);
        };
        checkManyTimes();
        process.send('checking');
      `,
    ],
    { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] },
  );
  const exited = once(checker, 'exit');
  await Promise.race([
    once(checker, 'message'),
    exited.then(([code]) => {
      throw new Error(`The checker exited with ${String(code)}`);
    }),
  ]);
  return {
    async [Symbol.asyncDispose]() {
      checker.kill('SIGKILL');
      await exited;
    },
  };
}

describe('FileLock', () => {
  test('of two processes that try a free lock at one instant exactly one gets it, and the other then sees it locked and gets it once it is let go', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('zukhruf-fs-');
    const path = join(directory.path, 'job.lock');
    await using first = await startContender(path);
    await using second = await startContender(path);

    // Act: two tries overlap in some rounds only. When a tie could refuse
    // both, it did in about 1 round of 20, so one round proves nothing.
    const rounds = [];
    for (let round = 0; round < 1000; round++) {
      const instant = Date.now() + 2;
      const [firstGotIt, secondGotIt] = await Promise.all([
        first.tryLockAt(instant),
        second.tryLockAt(instant),
      ]);
      const other = firstGotIt ? second : first;
      const otherSees = await other.check();
      if (firstGotIt) await first.unlock();
      if (secondGotIt) await second.unlock();
      const otherGetsItAfter = await other.tryLockAt(0);
      if (otherGetsItAfter) await other.unlock();
      rounds.push({ firstGotIt, secondGotIt, otherSees, otherGetsItAfter });
    }

    // Assert
    assert.deepEqual(
      rounds.filter(
        ({ firstGotIt, secondGotIt }) => firstGotIt === secondGotIt,
      ),
      [],
      'In each round one process must get the lock, not both and not none',
    );
    assert.deepEqual(
      new Set(rounds.map(({ otherSees }) => otherSees)),
      new Set(['locked']),
    );
    assert.deepEqual(
      new Set(rounds.map(({ otherGetsItAfter }) => otherGetsItAfter)),
      new Set([true]),
      'The refused process must get the lock that was let go',
    );
  });

  test('a read of the file that another process ends a moment later does not refuse the lock', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('zukhruf-fs-');
    const path = join(directory.path, 'job.lock');
    using lock = FileLock.open(path);
    await using reader = startReader(path);

    // Act: a busy machine can start the try after the read ended, or keep the
    // reader paused for longer than the try waits, so such a round is played
    // again.
    let locked = false;
    for (let round = 0; round < 50 && !locked; round++) {
      const end = await reader.read(20);
      const startedDuringRead = Date.now() < end;
      const got = lock.tryLock();
      locked = startedDuringRead && got;
      if (got) lock.unlock();
    }

    // Assert
    assert.equal(locked, true, 'Each try that met the read was refused');
  });

  test('of two processes that try a free lock while two others check it without a pause exactly one gets it', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('zukhruf-fs-');
    const path = join(directory.path, 'job.lock');
    await using first = await startContender(path);
    await using second = await startContender(path);
    await using _checker = await startNonstopChecker(path);
    await using _otherChecker = await startNonstopChecker(path);

    // Act
    const winners = [];
    for (let round = 0; round < 200; round++) {
      const instant = Date.now() + 2;
      const [firstGotIt, secondGotIt] = await Promise.all([
        first.tryLockAt(instant),
        second.tryLockAt(instant),
      ]);
      if (firstGotIt) await first.unlock();
      if (secondGotIt) await second.unlock();
      winners.push(Number(firstGotIt) + Number(secondGotIt));
    }

    // Assert
    assert.deepEqual(new Set(winners), new Set([1]));
  });

  test('while a process waits for a read to end before it gets the lock, each check answers locked and no other process gets the lock', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('zukhruf-fs-');
    const path = join(directory.path, 'job.lock');
    await using winner = await startContender(path);
    await using reader = startReader(path);
    using late = FileLock.open(path);

    // Act: a busy machine can end the read before the winner meets it, or keep
    // it open for longer than the winner waits. So only a round counts in which
    // the winner was seen to wait and then got the lock.
    const seenWhileWaiting = [];
    for (let round = 0; round < 100 && seenWhileWaiting.length < 10; round++) {
      const end = await reader.read(30);
      const outcome: { got?: boolean } = {};
      const trying = winner.tryLockAt(0).then((got) => (outcome.got = got));
      const seen = [];
      let checksDuringRead = 0;
      while (outcome.got === undefined) {
        const answer = FileLock.check(path);
        if (answer === 'locked' || seen.length > 0) {
          if (Date.now() < end) checksDuringRead++;
          const lateGotIt = late.tryLock();
          if (lateGotIt) late.unlock();
          seen.push(answer, lateGotIt);
        }
        await setImmediate();
      }
      if (await trying) {
        await winner.unlock();
        if (checksDuringRead > 1) seenWhileWaiting.push(new Set(seen));
      }
    }

    // Assert
    assert.deepEqual(
      seenWhileWaiting,
      Array.from({ length: 10 }, () => new Set(['locked', false])),
    );
  });

  test('a read that stays open refuses the lock, and the refused try leaves nothing locked for other processes', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('zukhruf-fs-');
    const path = join(directory.path, 'job.lock');
    using lock = FileLock.open(path);
    let gotDuringRead: boolean;
    let checkedDuringRead: string;
    {
      await using reader = startReader(path);
      await reader.read(20_000);

      // Act
      gotDuringRead = lock.tryLock();
      checkedDuringRead = FileLock.check(path);
    }
    const anotherProcessGotIt = await tryLockInAnotherProcess(path);

    // Assert
    assert.equal(gotDuringRead, false);
    assert.equal(
      checkedDuringRead,
      'unlocked',
      'The refused try must not look like a holder',
    );
    assert.equal(anotherProcessGotIt, true);
    assert.equal(lock.tryLock(), true, 'The next try must get the lock');
  });

  test('the kernel frees the lock of a holder that is killed, and the holder leaves no journal file', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('zukhruf-fs-');
    const path = join(directory.path, 'job.lock');
    const holder = await startHolder(keepsHandle(path));
    using lock = FileLock.open(path);
    try {
      assert.equal(
        lock.tryLock(),
        false,
        'A lock that another process holds must refuse',
      );

      // Act
      holder.kill();
      await holder.exited;

      // Assert
      assert.deepEqual(
        await readdir(directory.path),
        ['job.lock'],
        'A killed holder must leave no journal beside the file',
      );
      assert.equal(
        lock.tryLock(),
        true,
        'The lock of a killed holder must be free with no clean-up',
      );
    } finally {
      holder.kill();
    }
  });

  // Published versions and new versions run in separate processes. In one
  // process, SQLite's own lock bookkeeping can exclude two handles where the
  // kernel's locks would not, so these holders are other processes.
  test('a lock refuses while another process holds an exclusive transaction of the default journal, and is free after it dies', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('zukhruf-fs-');
    const path = join(directory.path, 'job.lock');
    const holder = await startHolder(holdsPublishedTransaction(path));
    using lock = FileLock.open(path);
    try {
      // Act
      const lockedWhilePublishedHolds = lock.tryLock();
      holder.kill();
      await holder.exited;
      const lockedAfterPublishedDied = lock.tryLock();

      // Assert
      assert.equal(
        lockedWhilePublishedHolds,
        false,
        'A transaction of a published version must refuse the lock',
      );
      assert.equal(lockedAfterPublishedDied, true);
    } finally {
      holder.kill();
    }
  });

  test('an exclusive transaction of the default journal is busy while another process holds the lock', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('zukhruf-fs-');
    const path = join(directory.path, 'job.lock');
    const holder = await startHolder(keepsHandle(path));
    using published = open(path, {
      journal: new UnchangedJournal(),
      timeout: 0,
    });
    try {
      // Act
      const beginning = () => published.exec('BEGIN EXCLUSIVE');

      // Assert
      assert.throws(
        beginning,
        { errcode: 5 },
        'A held lock must refuse the transaction of a published version',
      );
    } finally {
      holder.kill();
    }
  });

  test('a lock that another handle in this process holds refuses without a wait', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('zukhruf-fs-');
    const path = join(directory.path, 'job.lock');
    using holder = FileLock.open(path);
    using other = FileLock.open(path);
    assert.equal(holder.tryLock(), true, 'The holder must get the lock');

    // Act: load can slow one try, but it does not slow each of twenty.
    const tries = Array.from({ length: 20 }, () => {
      const started = performance.now();
      const locked = other.tryLock();
      return { locked, took: performance.now() - started };
    });

    // Assert
    assert.deepEqual(
      new Set(tries.map(({ locked }) => locked)),
      new Set([false]),
    );
    // A wait inside tryLock would block the event loop: callers wait between tries instead.
    // A busy timeout of 50 ms or more makes every try take at least that long.
    const fastest = Math.min(...tries.map(({ took }) => took));
    assert.ok(
      fastest < 40,
      `The fastest refusal took ${fastest.toFixed(1)} ms`,
    );
  });

  test('a held lock stays held after its handle is garbage collected', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('zukhruf-fs-');
    const path = join(directory.path, 'job.lock');
    using lock = FileLock.open(path);

    // Act
    const holder = await startHolder(dropsHandle(path));
    try {
      // Assert
      assert.equal(
        lock.tryLock(),
        false,
        'Garbage collection must not end a lock that nobody let go',
      );
    } finally {
      holder.kill();
    }
  });

  test('a file with other content makes tryLock throw, not refuse', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('zukhruf-fs-');
    const path = join(directory.path, 'job.lock');
    await writeFile(path, 'pid 4242 has held this file since an older release');
    using lock = FileLock.open(path);

    // Act
    const locking = () => lock.tryLock();

    // Assert: a refusal would make a caller wait for a holder that never lets go.
    assert.throws(locking, { errcode: 26 });
  });

  test('check tells a lock that another process holds from a free one and from a missing file, and creates no file', async () => {
    // Arrange: the presence of the mutex checks the lock of a caller in
    // another process, so a lock must refuse readers there too.
    await using directory = await new TemporaryFiles().directory('zukhruf-fs-');
    const path = join(directory.path, 'job.lock');
    const absent = join(directory.path, 'absent.lock');
    const holder = await startHolder(keepsHandle(path));
    try {
      // Act
      const whileHeld = FileLock.check(path);
      holder.kill();
      await holder.exited;
      const afterHolderDied = FileLock.check(path);
      const ofAbsent = FileLock.check(absent);

      // Assert
      assert.equal(whileHeld, 'locked');
      assert.equal(afterHolderDied, 'unlocked');
      assert.equal(ofAbsent, 'missing');
      assert.deepEqual(
        await readdir(directory.path),
        ['job.lock'],
        'A check must not create the file it checks',
      );
    } finally {
      holder.kill();
    }
  });

  // The single flight's coordinator checks the lock of a key in the process
  // that can hold it. A check closes its connection, and on Unix closing any
  // descriptor of the file drops the process's lock on it.
  test('a check in the process that holds the lock answers locked, and the lock stays held for other processes', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('zukhruf-fs-');
    const path = join(directory.path, 'job.lock');
    using lock = FileLock.open(path);
    assert.equal(lock.tryLock(), true, 'The holder must get the lock');

    // Act
    const checked = FileLock.check(path);
    const lockedElsewhereAfterCheck = await tryLockInAnotherProcess(path);
    lock.unlock();
    const lockedElsewhereAfterUnlock = await tryLockInAnotherProcess(path);

    // Assert
    assert.equal(
      checked,
      'locked',
      'A check in the holding process must see the lock',
    );
    assert.equal(
      lockedElsewhereAfterCheck,
      false,
      'The in-process check dropped the kernel lock: another process took it',
    );
    assert.equal(
      lockedElsewhereAfterUnlock,
      true,
      'Another process must get the lock after unlock',
    );
  });

  test('a second handle in the process that holds the lock is refused, and disposing it keeps the lock for other processes', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('zukhruf-fs-');
    const path = join(directory.path, 'job.lock');
    using lock = FileLock.open(path);
    assert.equal(lock.tryLock(), true, 'The holder must get the lock');

    // Act
    let lockedByOther: boolean;
    {
      using other = FileLock.open(path);
      lockedByOther = other.tryLock();
    }
    const lockedElsewhereAfterDispose = await tryLockInAnotherProcess(path);
    lock.unlock();
    const lockedElsewhereAfterUnlock = await tryLockInAnotherProcess(path);

    // Assert
    assert.equal(
      lockedByOther,
      false,
      'A second handle in the holding process must be refused',
    );
    assert.equal(
      lockedElsewhereAfterDispose,
      false,
      'Disposing the refused handle dropped the kernel lock: another process took it',
    );
    assert.equal(
      lockedElsewhereAfterUnlock,
      true,
      'Another process must get the lock after unlock',
    );
  });

  test('check throws for a directory at the path, as it is no file to lock', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('zukhruf-fs-');

    // Act
    const checking = () => FileLock.check(directory.path);

    // Assert
    assert.throws(checking, { code: 'ERR_SQLITE_ERROR' });
  });

  test(
    'check throws for a file that exists but cannot be read, as it is not missing',
    {
      skip:
        process.platform === 'win32' || process.getuid?.() === 0
          ? 'Windows has no file modes, and root reads any file'
          : false,
    },
    async () => {
      // Arrange
      await using directory = await new TemporaryFiles().directory(
        'zukhruf-fs-',
      );
      const path = join(directory.path, 'job.lock');
      await writeFile(path, '');
      await chmod(path, 0o000);

      // Act
      const checking = () => FileLock.check(path);

      // Assert
      assert.throws(checking, (error: unknown) => {
        assert.ok(error instanceof UnavailableError, String(error));
        assert.equal(error.path, path);
        assert.ok(Error.isError(error.cause));
        assert.ok('errcode' in error.cause);
        assert.equal(error.cause.errcode, 14);
        return true;
      });
    },
  );

  test(
    'a file that the process can read but not write makes tryLock throw the DeniedError each time, not take a lock that no other process sees',
    {
      skip:
        process.platform === 'win32' || process.getuid?.() === 0
          ? 'Windows has no file modes, and root writes any file'
          : false,
    },
    async () => {
      // Arrange
      await using directory = await new TemporaryFiles().directory(
        'zukhruf-fs-',
      );
      const path = join(directory.path, 'job.lock');
      await writeFile(path, '');
      await chmod(path, 0o444);
      using lock = FileLock.open(path);

      // Act
      const locking = () => lock.tryLock();

      // Assert: SQLite opens such a file read-only, and its exclusive
      // transaction then takes no lock that excludes another process.
      const denied = (error: unknown) => {
        assert.ok(error instanceof DeniedError, String(error));
        assert.equal(error.path, path);
        assert.ok(Error.isError(error.cause));
        assert.ok('errcode' in error.cause);
        assert.equal(error.cause.errcode, 8);
        return true;
      };
      assert.throws(locking, denied);
      assert.throws(locking, denied, 'A denied try must leave no transaction');
    },
  );

  test(
    'two processes never both hold the lock of a file that they can read but not write',
    {
      skip:
        process.platform === 'win32' || process.getuid?.() === 0
          ? 'Windows has no file modes, and root writes any file'
          : false,
    },
    async () => {
      // Arrange: the other process tries first and keeps what it got.
      await using directory = await new TemporaryFiles().directory(
        'zukhruf-fs-',
      );
      const path = join(directory.path, 'job.lock');
      await writeFile(path, '');
      await chmod(path, 0o444);
      const other = spawn(
        process.execPath,
        [
          '--input-type=module',
          '--eval',
          `
            ${importFileLock}
            const lock = FileLock.open(${JSON.stringify(path)});
            try {
              console.log(lock.tryLock() ? 'locked' : 'refused');
            } catch (error) {
              console.log(error.name);
            }
            setInterval(() => lock, 1000);
          `,
        ],
        { stdio: ['ignore', 'pipe', 'inherit'] },
      );
      const exited = once(other, 'exit');
      try {
        const printed: unknown[] = await once(
          createInterface({ input: other.stdout }),
          'line',
        );
        const [otherOutcome] = printed;
        using lock = FileLock.open(path);

        // Act
        const locking = () => lock.tryLock();

        // Assert
        assert.throws(locking, DeniedError);
        assert.equal(otherOutcome, 'DeniedError');
      } finally {
        other.kill('SIGKILL');
        await exited;
      }
    },
  );

  test('unlock and dispose free the lock for the next holder, and a second dispose does nothing', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('zukhruf-fs-');
    const path = join(directory.path, 'job.lock');
    using first = FileLock.open(path);
    using second = FileLock.open(path);
    assert.equal(first.tryLock(), true, 'The first handle must get the lock');

    // Act
    first.unlock();
    const secondAfterUnlock = second.tryLock();
    second.unlock();
    const firstAgain = first.tryLock();
    first[Symbol.dispose]();
    const secondAfterDispose = second.tryLock();
    // A throw of the second dispose fails the test.
    first[Symbol.dispose]();

    // Assert
    assert.equal(secondAfterUnlock, true, 'An unlock must free the lock');
    assert.equal(firstAgain, true, 'A handle must lock again after unlock');
    assert.equal(
      secondAfterDispose,
      true,
      'A dispose must free the lock that the handle held',
    );
  });

  test('tryLock on a handle that holds the lock, and unlock on one that does not, throw', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('zukhruf-fs-');
    const path = join(directory.path, 'job.lock');
    using holding = FileLock.open(path);
    using idle = FileLock.open(path);
    assert.equal(
      holding.tryLock(),
      true,
      'The holding handle must get the lock',
    );

    // Act
    const lockingAgain = () => holding.tryLock();
    const unlockingIdle = () => idle.unlock();

    // Assert
    assert.throws(lockingAgain, {
      message: `This handle holds the file lock ${JSON.stringify(path)} already.`,
    });
    assert.throws(unlockingIdle, {
      message: `This handle does not hold the file lock ${JSON.stringify(path)}.`,
    });
  });
});
