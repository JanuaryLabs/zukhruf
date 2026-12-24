import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmod, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { text } from 'node:stream/consumers';

import { createClock } from '@sinonjs/fake-timers';

import { describe, test } from '@zukhruf/parameterized-test';
import { DeniedError, open } from '@zukhruf/sqlite-open';

import { FileLock } from './file-lock.ts';
import { Presence } from './presence.ts';
import { TemporaryFiles } from './temporary-files.ts';

const importPresence = `import { Presence } from ${JSON.stringify(new URL('./presence.ts', import.meta.url).href)};`;

/** The value, or an error when there is none. */
function present<T>(value: T | null | undefined): T {
  if (value === null || value === undefined)
    throw new Error('The test expects a value here.');
  return value;
}

/**
 * Starts an owner in a new process that opens the presence at `path` and
 * stays until it is killed. Resolves once the owner says that it holds it.
 */
async function startOwner(path: string) {
  const owner = spawn(
    process.execPath,
    [
      '--input-type=module',
      '--eval',
      `
        ${importPresence}
        const presence = Presence.tryOpen(${JSON.stringify(path)});
        if (!presence) throw new Error('The owner must get its presence');
        setInterval(() => presence, 1000);
        console.log('present');
      `,
    ],
    { stdio: ['ignore', 'pipe', 'inherit'] },
  );
  const exited: Promise<unknown[]> = once(owner, 'exit');
  const printed: unknown[] = await Promise.race([
    once(createInterface({ input: owner.stdout }), 'line'),
    exited.then(([code]) => {
      throw new Error(
        `The owner exited with ${String(code)} before it was present`,
      );
    }),
  ]);
  const [line] = printed;
  assert.equal(line, 'present');
  return {
    exited,
    kill: () => owner.kill('SIGKILL'),
  };
}

/**
 * Runs `expression` in a new process that imports `Presence`, and gives what
 * it printed. Only another process sees a lock that the kernel dropped.
 */
async function inAnotherProcess(expression: string): Promise<string> {
  const other = spawn(
    process.execPath,
    [
      '--input-type=module',
      '--eval',
      `${importPresence} console.log(${expression});`,
    ],
    { stdio: ['ignore', 'pipe', 'inherit'] },
  );
  const closed: Promise<unknown[]> = once(other, 'close');
  const [output, [code]] = await Promise.all([text(other.stdout), closed]);
  assert.equal(code, 0, 'The other process must exit cleanly');
  return output.trimEnd();
}

/**
 * Opens a presence at each of `count` paths in `directory`, and ends each one
 * with its file kept: the file of an owner that stopped.
 */
function endedPresences(directory: string, count: number): string[] {
  return Array.from({ length: count }, (_, index) => {
    const path = join(directory, `${index}.presence`);
    const presence = Presence.tryOpen(path);
    assert.ok(presence, 'The owner must get its presence');
    presence[Symbol.dispose]();
    return path;
  });
}

/**
 * Starts `count` processes that check each of `paths` in turn, again and
 * again with a pause of 1 ms until it is missing, as a reader that waits for
 * the file to go: for at most 10 seconds. A check with no pause is the case
 * in which removeIfEnded gives up after 1 second (ADR 0010), and three of
 * them failed this test on a starved Linux runner (#5837). Resolves once each
 * one checked the first path. Disposing the result stops them.
 */
async function startCheckers(paths: string[], count: number) {
  const checkers = Array.from({ length: count }, () =>
    spawn(
      process.execPath,
      [
        '--input-type=module',
        '--eval',
        `
          ${importPresence}
          const paths = ${JSON.stringify(paths)};
          const end = Date.now() + 10_000;
          Presence.check(paths[0]);
          console.log('checking');
          for (const path of paths) {
            while (Date.now() < end && Presence.check(path) !== 'missing') {
              await new Promise((resolve) => setTimeout(resolve, 1));
            }
          }
        `,
      ],
      { stdio: ['ignore', 'pipe', 'inherit'] },
    ),
  );
  const exited = checkers.map((checker) => once(checker, 'exit'));
  const stop = {
    async [Symbol.asyncDispose]() {
      for (const checker of checkers) checker.kill('SIGKILL');
      await Promise.all(exited);
    },
  };
  try {
    await Promise.all(
      checkers.map(async (checker) => {
        const printed: unknown[] = await once(
          createInterface({ input: checker.stdout }),
          'line',
        );
        const [line] = printed;
        assert.equal(line, 'checking');
      }),
    );
  } catch (error) {
    await stop[Symbol.asyncDispose]();
    throw error;
  }
  return stop;
}

/**
 * Starts a process that calls `removeIfEnded` on each of `paths` once it
 * reads a line, and prints the results. `answer` gives its next line.
 */
function startDeleter(paths: string[]) {
  const deleter = spawn(
    process.execPath,
    [
      '--input-type=module',
      '--eval',
      `
        import { once } from 'node:events';
        ${importPresence}
        console.log('ready');
        await once(process.stdin, 'data');
        const results = [];
        for (const path of ${JSON.stringify(paths)}) {
          results.push(await Presence.removeIfEnded(path, { clock: globalThis }));
        }
        console.log(JSON.stringify(results));
        process.exit(0);
      `,
    ],
    { stdio: ['pipe', 'pipe', 'inherit'] },
  );
  const lines = createInterface({ input: deleter.stdout })[
    Symbol.asyncIterator
  ]();
  return {
    go: () => deleter.stdin.write('go\n'),
    async answer(): Promise<string> {
      const { value } = await lines.next();
      if (typeof value !== 'string') {
        throw new Error('The deleter exited before it answered');
      }
      return value;
    },
    kill: () => deleter.kill('SIGKILL'),
  };
}

/** Starts two deleters of `paths`, lets both start at once, and gives the results of each. */
async function removeInTwoProcesses(
  paths: string[],
): Promise<[string[], string[]]> {
  const deleters = [startDeleter(paths), startDeleter(paths)] as const;
  try {
    for (const deleter of deleters) {
      assert.equal(await deleter.answer(), 'ready');
    }
    for (const deleter of deleters) deleter.go();
    const [first, second] = await Promise.all([
      deleters[0].answer(),
      deleters[1].answer(),
    ]);
    return [JSON.parse(first), JSON.parse(second)];
  } finally {
    for (const deleter of deleters) deleter.kill();
  }
}

/**
 * Starts a process that reads the file at `path` as a check does, and keeps
 * its read open until it is killed: a check that never pauses. No operation
 * of `Presence` holds a check open, so it reads through `node:sqlite`, as
 * `check` does. Resolves once the read holds the file.
 */
async function startEndlessCheck(path: string) {
  const reader = spawn(
    process.execPath,
    [
      '--input-type=module',
      '--eval',
      `
        import { DatabaseSync } from 'node:sqlite';
        const database = new DatabaseSync(${JSON.stringify(path)}, { readOnly: true });
        database.exec('BEGIN');
        database.prepare('SELECT count(*) FROM sqlite_schema').get();
        setInterval(() => database, 1000);
        console.log('reading');
      `,
    ],
    { stdio: ['ignore', 'pipe', 'inherit'] },
  );
  const exited = once(reader, 'exit');
  const stop = {
    async [Symbol.asyncDispose]() {
      reader.kill('SIGKILL');
      await exited;
    },
  };
  try {
    const printed: unknown[] = await once(
      createInterface({ input: reader.stdout }),
      'line',
    );
    const [line] = printed;
    assert.equal(line, 'reading');
  } catch (error) {
    await stop[Symbol.asyncDispose]();
    throw error;
  }
  return stop;
}

/**
 * Holders that keep the lock of a presence file for a moment, in this
 * process: a check reads the file in a transaction, and a deleter holds the
 * exclusive lock while it deletes the file.
 */
const momentaryHolders = [
  {
    name: 'a check',
    hold: (path: string): Disposable => {
      const reader = open(path, { readOnly: true, timeout: 0 });
      reader.exec('BEGIN');
      reader.prepare('SELECT count(*) FROM sqlite_schema').get();
      return { [Symbol.dispose]: () => reader.close() };
    },
  },
  {
    name: 'a deleter',
    hold: (path: string): Disposable => {
      const lock = FileLock.open(path);
      assert.equal(lock.tryLock(), true, 'The deleter must get the lock');
      return lock;
    },
  },
];

describe('Presence', () => {
  test('a check tells an owner that runs from one that was killed and from a file that is missing, and creates no file', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('zukhruf-fs-');
    const path = join(directory.path, 'owner.presence');
    const absent = join(directory.path, 'absent.presence');
    const owner = await startOwner(path);
    try {
      // Act
      const whileOwnerRuns = Presence.check(path);
      owner.kill();
      await owner.exited;
      const afterOwnerWasKilled = Presence.check(path);
      const ofAbsent = Presence.check(absent);

      // Assert
      assert.equal(whileOwnerRuns, 'present');
      assert.equal(afterOwnerWasKilled, 'ended');
      assert.equal(ofAbsent, 'missing');
      assert.deepEqual(
        await readdir(directory.path),
        ['owner.presence'],
        'A check must not create the file that it checks',
      );
    } finally {
      owner.kill();
    }
  });

  test('an open of a presence that another process holds returns undefined, and the open of an ended one gets it and keeps the same file', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('zukhruf-fs-');
    const path = join(directory.path, 'owner.presence');
    const owner = await startOwner(path);
    try {
      // Act
      const whileOwnerRuns = Presence.tryOpen(path);
      owner.kill();
      await owner.exited;
      using afterOwnerWasKilled = Presence.tryOpen(path);

      // Assert
      assert.equal(
        whileOwnerRuns,
        undefined,
        'A presence that another process holds must not open',
      );
      assert.ok(
        afterOwnerWasKilled,
        'The presence of a killed owner must open with no clean-up',
      );
      assert.equal(afterOwnerWasKilled.path, path);
      assert.equal(
        await inAnotherProcess(`Presence.check(${JSON.stringify(path)})`),
        'present',
      );
    } finally {
      owner.kill();
    }
  });

  test('removeIfEnded removes the file of an ended presence that other processes check in a loop with a pause', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('zukhruf-fs-');
    const paths = endedPresences(directory.path, 50);
    await using _checkers = await startCheckers(paths, 3);

    // Act
    const results = [];
    for (const path of paths) {
      results.push(await Presence.removeIfEnded(path, { clock: globalThis }));
    }

    // Assert
    assert.deepEqual(
      results,
      paths.map(() => 'removed'),
      'A check holds the lock for a moment; the deleter must wait it out',
    );
    assert.deepEqual(await readdir(directory.path), []);
  });

  test('removeIfEnded keeps the file of an owner that runs', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('zukhruf-fs-');
    const path = join(directory.path, 'owner.presence');
    const owner = await startOwner(path);
    try {
      // Act
      const result = await Presence.removeIfEnded(path, { clock: globalThis });

      // Assert
      assert.equal(result, 'present');
      assert.deepEqual(await readdir(directory.path), ['owner.presence']);
      assert.equal(Presence.check(path), 'present');
    } finally {
      owner.kill();
    }
  });

  test('removeIfEnded of a path with no file resolves missing and creates no file', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('zukhruf-fs-');
    const path = join(directory.path, 'absent.presence');

    // Act
    const result = await Presence.removeIfEnded(path, { clock: globalThis });

    // Assert
    assert.equal(result, 'missing');
    assert.deepEqual(await readdir(directory.path), []);
  });

  test('two processes that remove the same ended presences at once remove each file one time and leave no file', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('zukhruf-fs-');
    const paths = endedPresences(directory.path, 20);

    // Act
    const [first, second] = await removeInTwoProcesses(paths);

    // Assert
    for (const [index, path] of paths.entries()) {
      const results = [first[index], second[index]];
      assert.equal(
        results.filter((result) => result === 'removed').length,
        1,
        `${path}: ${results.join(', ')}. A deleter that creates the file again removes it a second time`,
      );
    }
    assert.deepEqual(await readdir(directory.path), []);
  });

  test('processes that remove one path while owners open it again and again never delete the file of an owner that runs, and none of them fails', async () => {
    // Arrange: three deleters work on the one path in which each owner makes a
    // new file. A deleter can thus lock the file that another one deleted,
    // while the next owner holds the new file at the path (#9684).
    await using directory = await new TemporaryFiles().directory('zukhruf-fs-');
    const path = JSON.stringify(join(directory.path, 'owner.presence'));
    await using deleters = new AsyncDisposableStack();
    const started = Array.from({ length: 3 }, () => {
      const deleter = spawn(
        process.execPath,
        [
          '--input-type=module',
          '--eval',
          `
            ${importPresence}
            let stopped = false;
            process.stdin.once('data', () => (stopped = true));
            let failure = 'none';
            console.log('deleting');
            while (!stopped) {
              try {
                await Presence.removeIfEnded(${path}, { clock: globalThis });
              } catch (error) {
                failure = String(error);
              }
              await new Promise(setImmediate);
            }
            console.log(failure);
            process.exit(0);
          `,
        ],
        { stdio: ['pipe', 'pipe', 'inherit'] },
      );
      const exited = once(deleter, 'exit');
      deleters.defer(async () => {
        deleter.kill('SIGKILL');
        await exited;
      });
      const lines = createInterface({ input: deleter.stdout })[
        Symbol.asyncIterator
      ]();
      return { deleter, lines };
    });
    for (const { lines } of started) {
      assert.equal((await lines.next()).value, 'deleting');
    }

    // Act
    const lost = await inAnotherProcess(`await (async () => {
      let lost = 0;
      for (let opened = 0; opened < 3000; ) {
        using owner = Presence.tryOpen(${path});
        if (owner) {
          opened++;
          const until = performance.now() + 1;
          while (performance.now() < until);
          if (Presence.check(${path}) !== 'present') lost++;
        }
        await new Promise(setImmediate);
      }
      return String(lost);
    })()`);
    const failures = [];
    for (const { deleter, lines } of started) {
      deleter.stdin.write('stop\n');
      failures.push((await lines.next()).value);
    }

    // Assert
    assert.equal(lost, '0', 'A deleter removed the file of a live owner');
    assert.deepEqual(failures, ['none', 'none', 'none']);
  });

  test('remove ends the presence and deletes its file, and a disposal after it does nothing', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('zukhruf-fs-');
    const path = join(directory.path, 'owner.presence');
    const presence = Presence.tryOpen(path);
    assert.ok(presence, 'The owner must get its presence');

    // Act
    await presence.remove({ clock: globalThis });
    // A throw of the disposal fails the test.
    presence[Symbol.dispose]();

    // Assert
    assert.deepEqual(await readdir(directory.path), []);
    assert.equal(
      await inAnotherProcess(`Presence.check(${JSON.stringify(path)})`),
      'missing',
    );
  });

  test('a disposal ends the presence for other processes and keeps its file, and a second disposal does nothing', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('zukhruf-fs-');
    const path = join(directory.path, 'owner.presence');
    const presence = Presence.tryOpen(path);
    assert.ok(presence, 'The owner must get its presence');
    const whileOpen = await inAnotherProcess(
      `Presence.check(${JSON.stringify(path)})`,
    );

    // Act
    presence[Symbol.dispose]();
    // A throw of the second disposal fails the test.
    presence[Symbol.dispose]();

    // Assert
    assert.equal(whileOpen, 'present');
    assert.equal(
      await inAnotherProcess(`Presence.check(${JSON.stringify(path)})`),
      'ended',
    );
    assert.deepEqual(await readdir(directory.path), ['owner.presence']);
  });

  test("a check and an open in the owner's own process see the presence, and other processes still see it after them", async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('zukhruf-fs-');
    const path = join(directory.path, 'owner.presence');
    using presence = Presence.tryOpen(path);
    assert.ok(presence, 'The owner must get its presence');

    // Act
    const checked = Presence.check(path);
    const opened = Presence.tryOpen(path);

    // Assert
    assert.equal(checked, 'present');
    assert.equal(
      opened,
      undefined,
      "A deleter in the owner's process must not get a presence that runs",
    );
    assert.equal(
      await inAnotherProcess(`Presence.check(${JSON.stringify(path)})`),
      'present',
      'A check or an open in the owner process dropped the kernel lock',
    );
  });

  test('removeIfEnded of an ended presence that another process checks without a pause gives up after 1 second with its error, not before and not much later, and the file stays', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('zukhruf-fs-');
    const path = present(endedPresences(directory.path, 1)[0]);
    await using _check = await startEndlessCheck(path);
    const clock = createClock();
    const outcome = { settled: false };
    const removing = Presence.removeIfEnded(path, { clock });
    removing.then(
      () => (outcome.settled = true),
      () => (outcome.settled = true),
    );

    // Act: each attempt is synchronous, so the fake clock alone paces the
    // deleter's waits between checks.
    while (clock.now < 1000 && !outcome.settled) await clock.tickAsync(5);
    const settledBeforeOneSecond = outcome.settled;
    await clock.tickAsync(100);

    // Assert: the last wait of the backoff is 100 ms, so the give-up comes
    // within 100 ms after 1 second.
    assert.equal(
      settledBeforeOneSecond,
      false,
      `The deleter must wait out checks for 1 second; it settled at ${clock.now} ms`,
    );
    assert.equal(
      outcome.settled,
      true,
      'The deleter must give up within 100 ms after 1 second',
    );
    await assert.rejects(removing, {
      message: `The presence ${JSON.stringify(path)} has ended, but other processes checked it without a pause for 1 second, so its file stays.`,
    });
    assert.deepEqual(await readdir(directory.path), ['0.presence']);
  });

  void test.each(momentaryHolders, ({ name, hold }) =>
    test(`open waits while ${name} holds the file for a moment, and gets the presence once it lets go`, async () => {
      // Arrange
      await using directory = await new TemporaryFiles().directory(
        'zukhruf-fs-',
      );
      const path = present(endedPresences(directory.path, 1)[0]);
      using holder = new DisposableStack();
      holder.use(hold(path));
      const released = setTimeout(() => holder.dispose(), 100);
      try {
        // Act
        using opened = await Presence.open(path, { clock: globalThis });

        // Assert
        assert.ok(opened, 'A holder for a moment must not keep the presence');
        assert.equal(
          await inAnotherProcess(`Presence.check(${JSON.stringify(path)})`),
          'present',
        );
      } finally {
        clearTimeout(released);
      }
    }),
  );

  test('open of a presence that an owner in another process holds resolves undefined after 1 second, not before, and the owner keeps it', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('zukhruf-fs-');
    const path = join(directory.path, 'owner.presence');
    const owner = await startOwner(path);
    try {
      const clock = createClock();
      const outcome = { settled: false };
      const opening = Presence.open(path, { clock });
      opening.then(
        () => (outcome.settled = true),
        () => (outcome.settled = true),
      );

      // Act
      while (clock.now < 1000 && !outcome.settled) await clock.tickAsync(5);
      const settledBeforeOneSecond = outcome.settled;
      await clock.tickAsync(100);

      // Assert
      assert.equal(
        settledBeforeOneSecond,
        false,
        `open must wait for 1 second before it names an owner; it settled at ${clock.now} ms`,
      );
      assert.equal(
        outcome.settled,
        true,
        'open must settle within 100 ms after 1 second',
      );
      assert.equal(await opening, undefined);
      assert.equal(Presence.check(path), 'present');
    } finally {
      owner.kill();
    }
  });

  test('open of a presence that another process checks without a pause gives up after 1 second with its error, not before and not much later', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('zukhruf-fs-');
    const path = present(endedPresences(directory.path, 1)[0]);
    await using _check = await startEndlessCheck(path);
    const clock = createClock();
    const outcome = { settled: false };
    const opening = Presence.open(path, { clock });
    opening.then(
      () => (outcome.settled = true),
      () => (outcome.settled = true),
    );

    // Act
    while (clock.now < 1000 && !outcome.settled) await clock.tickAsync(5);
    const settledBeforeOneSecond = outcome.settled;
    await clock.tickAsync(100);

    // Assert
    assert.equal(
      settledBeforeOneSecond,
      false,
      `open must wait out checks for 1 second; it settled at ${clock.now} ms`,
    );
    assert.equal(
      outcome.settled,
      true,
      'open must give up within 100 ms after 1 second',
    );
    await assert.rejects(opening, {
      message: `The presence ${JSON.stringify(path)} is free, but other processes checked it without a pause for 1 second, so it cannot be opened.`,
    });
    assert.equal(Presence.check(path), 'ended');
  });

  test(
    'a presence file that the process may not read makes check, tryOpen and removeIfEnded throw the DeniedError of the open, not read it as missing, and the file stays',
    {
      skip:
        process.platform === 'win32'
          ? 'Windows has no POSIX mode bits'
          : process.getuid?.() === 0
            ? 'root reads a file without read permission'
            : false,
    },
    async () => {
      // Arrange
      await using directory = await new TemporaryFiles().directory(
        'zukhruf-fs-',
      );
      const path = present(endedPresences(directory.path, 1)[0]);
      await chmod(path, 0o000);
      try {
        // Act
        const checking = () => Presence.check(path);
        const opening = () => Presence.tryOpen(path);
        const removing = Presence.removeIfEnded(path, { clock: globalThis });

        // Assert
        assert.throws(checking, DeniedError);
        assert.throws(opening, DeniedError);
        await assert.rejects(removing, DeniedError);
        assert.deepEqual(await readdir(directory.path), ['0.presence']);
      } finally {
        await chmod(path, 0o600);
      }
    },
  );

  test(
    'a presence file that the process can read but not write makes tryOpen and removeIfEnded throw the DeniedError at once, and the file stays',
    {
      skip:
        process.platform === 'win32'
          ? 'Windows has no POSIX mode bits'
          : process.getuid?.() === 0
            ? 'root writes a file without write permission'
            : false,
    },
    async () => {
      // Arrange
      await using directory = await new TemporaryFiles().directory(
        'zukhruf-fs-',
      );
      const path = present(endedPresences(directory.path, 1)[0]);
      await chmod(path, 0o444);

      // Act: tryOpen runs in another process, as a fault there loops without
      // an end and blocks the process that calls it.
      const opener = spawn(
        process.execPath,
        [
          '--input-type=module',
          '--eval',
          `
            ${importPresence}
            try {
              console.log(Presence.tryOpen(${JSON.stringify(path)}) ? 'opened' : 'refused');
            } catch (error) {
              console.log(error.name);
            }
          `,
        ],
        { stdio: ['ignore', 'pipe', 'inherit'], timeout: 5000 },
      );
      const closed: Promise<unknown[]> = once(opener, 'exit');
      const [opened, [, signal]] = await Promise.all([
        text(opener.stdout),
        closed,
      ]);
      const removing = Presence.removeIfEnded(path, { clock: globalThis });

      // Assert
      await assert.rejects(removing, (error) => {
        assert.ok(error instanceof DeniedError);
        assert.equal(error.path, path);
        return true;
      });
      assert.equal(signal, null, 'tryOpen must return, not loop');
      assert.equal(opened.trimEnd(), 'DeniedError');
      assert.deepEqual(await readdir(directory.path), ['0.presence']);
    },
  );
});
