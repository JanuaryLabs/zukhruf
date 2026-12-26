import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setImmediate as nextTurn } from 'node:timers/promises';

import { createClock } from '@sinonjs/fake-timers';

import { describe, test } from '@zukhruf/parameterized-test';

import { FileLock } from './file-lock.ts';
import { PresenceGroup } from './presence-group.ts';
import { TemporaryFiles } from './temporary-files.ts';

/**
 * Runs `script` in a new process that has the `group` of `folder`. `line`
 * gives the next line that it prints, and a disposal kills it.
 */
function startProcess(folder: string, script: string) {
  const child = spawn(
    process.execPath,
    [
      '--input-type=module',
      '--eval',
      `
        import { PresenceGroup } from ${JSON.stringify(new URL('./presence-group.ts', import.meta.url).href)};
        const clock = globalThis;
        const group = new PresenceGroup(${JSON.stringify(folder)});
        ${script}
      `,
    ],
    { stdio: ['pipe', 'pipe', 'inherit'] },
  );
  const exited = once(child, 'exit');
  const lines = createInterface({ input: child.stdout })[
    Symbol.asyncIterator
  ]();
  return {
    async line(): Promise<string> {
      const { value } = await lines.next();
      if (typeof value !== 'string') {
        throw new Error('The process ended before it printed a line');
      }
      return value;
    },
    say: (text: string) => child.stdin.write(`${text}\n`),
    freeze: () => child.kill('SIGSTOP'),
    async kill() {
      child.kill('SIGKILL');
      await exited;
    },
    async [Symbol.asyncDispose]() {
      child.kill('SIGKILL');
      await exited;
    },
  };
}

/** Starts a process that joins as `name` and stays until it is killed. */
async function startMember(folder: string, name: string) {
  await using started = new AsyncDisposableStack();
  const member = started.use(
    startProcess(
      folder,
      `
        const member = await group.join(${JSON.stringify(name)}, { clock });
        setInterval(() => member, 1000);
        console.log('joined');
      `,
    ),
  );
  assert.equal(await member.line(), 'joined');
  started.move();
  return member;
}

describe('PresenceGroup', () => {
  test('a member in another process runs and is listed until a SIGKILL, and then a sweep deletes its file', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('zukhruf-fs-');
    const group = new PresenceGroup(directory.path);
    await using member = await startMember(directory.path, 'a');

    // Act
    const runs = group.has('a');
    const listed = await group.members();
    await member.kill();
    const runsAfterKill = group.has('a');
    const listedAfterKill = await group.members();
    const filesAfterKill = await readdir(directory.path);
    await group.sweep({ clock: globalThis });

    // Assert
    assert.equal(runs, true);
    assert.deepEqual(listed, ['a']);
    assert.equal(runsAfterKill, false);
    assert.deepEqual(listedAfterKill, []);
    assert.deepEqual(
      filesAfterKill,
      ['a.presence'],
      'A question must not delete the file of an ended member',
    );
    assert.deepEqual(await readdir(directory.path), []);
  });

  test('the first join creates the folder, a member that leaves deletes its own file, and a second disposal does nothing', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('zukhruf-fs-');
    const folder = join(directory.path, 'app', 'members');
    const group = new PresenceGroup(folder);

    // Act
    const member = await group.join('a', { clock: globalThis });
    const filesWhileJoined = await readdir(folder);
    await member[Symbol.asyncDispose]();
    const runsAfterLeave = group.has('a');
    const filesAfterLeave = await readdir(folder);

    // Assert
    assert.deepEqual(filesWhileJoined, ['a.presence']);
    assert.equal(runsAfterLeave, false);
    assert.deepEqual(filesAfterLeave, []);
    // A throw of the second disposal fails the test.
    await member[Symbol.asyncDispose]();
  });

  test(
    'a frozen member still runs, and a sweep keeps it',
    {
      skip: process.platform === 'win32' ? 'Windows has no SIGSTOP' : false,
    },
    async () => {
      // Arrange
      await using directory = await new TemporaryFiles().directory(
        'zukhruf-fs-',
      );
      const group = new PresenceGroup(directory.path);
      await using member = await startMember(directory.path, 'a');
      member.freeze();

      // Act
      await group.sweep({ clock: globalThis });

      // Assert
      assert.equal(group.has('a'), true);
      assert.deepEqual(await group.members(), ['a']);
      assert.deepEqual(await readdir(directory.path), ['a.presence']);
    },
  );

  test('a name that runs in this process cannot be joined again here or from another process, the error names its file, and the member stays', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('zukhruf-fs-');
    const group = new PresenceGroup(directory.path);
    const path = join(directory.path, 'a.presence');
    await using _member = await group.join('a', { clock: globalThis });
    await using other = startProcess(
      directory.path,
      `
        await group.join('a', { clock }).then(
          () => console.log('joined'),
          (error) => console.log(error.message),
        );
        console.log(String(group.has('a')));
      `,
    );
    const clock = createClock();

    // Act
    const joining = group.join('a', { clock });
    const refused = assert.rejects(joining, (error) => {
      assert.ok(Error.isError(error));
      assert.ok(error.message.includes(JSON.stringify(path)), error.message);
      return true;
    });
    const outcome = { settled: false };
    joining.then(
      () => (outcome.settled = true),
      () => (outcome.settled = true),
    );
    while (!outcome.settled) await clock.tickAsync(100);
    const answerOfOther = await other.line();
    const seenByOther = await other.line();

    // Assert
    await refused;
    assert.ok(answerOfOther.includes(JSON.stringify(path)), answerOfOther);
    assert.equal(seenByOther, 'true', 'The refused joins must keep the member');
  });

  test('a joiner whose file is there but not locked yet survives a sweep at that moment', async () => {
    // Arrange: a deleter of another handle holds the file, so the join has
    // made no claim yet; when the deleter lets go, the file is unlocked, and
    // the sweep deletes it before the join tries again.
    await using directory = await new TemporaryFiles().directory('zukhruf-fs-');
    const group = new PresenceGroup(directory.path);
    using holder = FileLock.open(join(directory.path, 'a.presence'));
    assert.equal(holder.tryLock(), true);
    const clock = createClock();
    const joining = group.join('a', { clock });
    const outcome = { settled: false };
    joining.then(
      () => (outcome.settled = true),
      () => (outcome.settled = true),
    );
    while (!outcome.settled && clock.countTimers() === 0) {
      await nextTurn();
    }
    holder[Symbol.dispose]();
    const filesBeforeSweep = await readdir(directory.path);

    // Act
    await group.sweep({ clock: globalThis });
    const filesAfterSweep = await readdir(directory.path);
    await clock.tickAsync(1000);
    await using _member = await joining;
    await group.sweep({ clock: globalThis });

    // Assert
    assert.deepEqual(filesBeforeSweep, ['a.presence']);
    assert.deepEqual(filesAfterSweep, [], 'The sweep must meet the joiner');
    assert.equal(group.has('a'), true);
    assert.deepEqual(await group.members(), ['a']);
  });

  test('joins and sweeps of several processes at the same time lose no member that runs', async () => {
    // Arrange: each process joins, looks for its own file, leaves every
    // second time, and sweeps between its joins. It answers with the names
    // that it still has.
    await using directory = await new TemporaryFiles().directory('zukhruf-fs-');
    const group = new PresenceGroup(directory.path);
    await using processes = new AsyncDisposableStack();
    const joiners = Array.from({ length: 4 }, (_, index) =>
      processes.use(
        startProcess(
          directory.path,
          `
            import { once } from 'node:events';
            import { setTimeout as pause } from 'node:timers/promises';
            console.log('ready');
            await once(process.stdin, 'data');
            const kept = new Map();
            for (let turn = 0; turn < 40; turn++) {
              const name = '${index}-' + turn;
              const member = await group.join(name, { clock });
              if (!group.has(name)) throw new Error(name + ' was lost');
              if (turn % 2) await member[Symbol.asyncDispose]();
              else kept.set(name, member);
              await group.sweep({ clock });
              await pause(1);
            }
            setInterval(() => kept, 1000);
            console.log(JSON.stringify([...kept.keys()]));
          `,
        ),
      ),
    );
    for (const joiner of joiners) assert.equal(await joiner.line(), 'ready');

    // Act
    for (const joiner of joiners) joiner.say('go');
    const kept: string[] = [];
    for (const joiner of joiners) {
      const names: unknown = JSON.parse(await joiner.line());
      if (!Array.isArray(names))
        throw new TypeError('The joiner gave no list.');
      kept.push(...names.map(String));
    }
    await group.sweep({ clock: globalThis });

    // Assert
    assert.equal(kept.length, 80);
    assert.deepEqual((await group.members()).sort(), kept.sort());
  });

  test('a list and a sweep leave every other file and folder of the folder alone', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory(
      'zukhruf-fs-',
      {
        files: {
          'a.snapshot': '{}',
          '.presence': '',
          '..presence': '',
          'drafts/b.presence': '',
        },
      },
    );
    await mkdir(join(directory.path, 'folder.presence'));
    await writeFile(join(directory.path, 'ended.presence'), '');
    const group = new PresenceGroup(directory.path);
    await using _member = await group.join('a', { clock: globalThis });

    // Act
    const members = await group.members();
    await group.sweep({ clock: globalThis });

    // Assert
    assert.deepEqual(members, ['a']);
    assert.deepEqual((await readdir(directory.path)).sort(), [
      '..presence',
      '.presence',
      'a.presence',
      'a.snapshot',
      'drafts',
      'folder.presence',
    ]);
    assert.deepEqual(await readdir(join(directory.path, 'drafts')), [
      'b.presence',
    ]);
  });

  test('a group with no folder has no members, a sweep of it does nothing, and neither creates the folder', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('zukhruf-fs-');
    const folder = join(directory.path, 'members');
    const group = new PresenceGroup(folder);

    // Act
    const runs = group.has('a');
    const members = await group.members();
    await group.sweep({ clock: globalThis });

    // Assert
    assert.equal(runs, false);
    assert.deepEqual(members, []);
    assert.equal(existsSync(folder), false);
  });

  void test.each(
    [
      { title: 'an empty name', name: '' },
      { title: 'the parent folder', name: '..' },
      { title: 'a name in another folder', name: '../a' },
      { title: 'a name in a folder below', name: 'a/b' },
      { title: 'a name with a NUL character', name: 'a\0b' },
      { title: 'a name with a lone surrogate', name: 'a\uD800' },
      { title: 'a name too long for a file', name: 'a'.repeat(247) },
    ],
    ({ title, name }) =>
      test(`${title} is refused with a TypeError before a file or the folder is made`, async () => {
        // Arrange
        await using directory = await new TemporaryFiles().directory(
          'zukhruf-fs-',
        );
        const group = new PresenceGroup(join(directory.path, 'members'));
        const refusal = { name: 'TypeError', code: 'ERR_INVALID_ARG_VALUE' };

        // Act
        const joining = group.join(name, { clock: globalThis });
        const asking = () => group.has(name);

        // Assert
        await assert.rejects(joining, refusal);
        assert.throws(asking, refusal);
        assert.deepEqual(await readdir(directory.path), []);
      }),
  );

  void test.each([['a\\b'], ['a:b']] as const, ([name]) =>
    test(
      `on Windows the name ${JSON.stringify(name)} is refused with a TypeError before a file or the folder is made`,
      {
        skip:
          process.platform === 'win32'
            ? false
            : 'only Windows refuses a "\\" or a ":" in a name',
      },
      async () => {
        // Arrange
        await using directory = await new TemporaryFiles().directory(
          'zukhruf-fs-',
        );
        const group = new PresenceGroup(join(directory.path, 'members'));
        const refusal = { name: 'TypeError', code: 'ERR_INVALID_ARG_VALUE' };

        // Act
        const joining = group.join(name, { clock: globalThis });
        const asking = () => group.has(name);

        // Assert
        await assert.rejects(joining, refusal);
        assert.throws(asking, refusal);
        assert.deepEqual(await readdir(directory.path), []);
      },
    ),
  );

  test('the longest name that fits its file, with dots, spaces and other scripts, joins and is listed as it was given', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('zukhruf-fs-');
    const group = new PresenceGroup(directory.path);
    const names = ['a'.repeat(246), 'mutex-1.sock', 'Run 7 عمل'];

    // Act
    await using members = new AsyncDisposableStack();
    for (const name of names) {
      members.use(await group.join(name, { clock: globalThis }));
    }

    // Assert
    assert.deepEqual((await group.members()).sort(), names.sort());
  });
});
