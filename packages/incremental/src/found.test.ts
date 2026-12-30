import assert from 'node:assert/strict';
import {
  constants,
  mkdir,
  open,
  readFile,
  readdir,
  readlink,
  realpath,
  rename,
  rm,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';

import { test } from '@testrig/parameterized';

import { TemporaryFiles } from '@zukhruf/fs';
import { Command, NodeCommand } from '@zukhruf/process';

import { DanglingLink, find, removeIf } from './found.ts';

void test.each(
  [
    {
      change: 'is replaced',
      act: async (file: string) => {
        await writeFile(`${file}.new`, 'y');
        await rename(`${file}.new`, file);
      },
      left: ['x.txt'],
    },
    {
      change: 'is edited in place',
      act: (file: string) => writeFile(file, 'y'),
      left: ['x.txt'],
    },
    {
      change: 'is replaced by a link to other bytes',
      act: async (file: string) => {
        await writeFile(`${file}.new`, 'y');
        await rm(file);
        await symlink('x.txt.new', file);
      },
      left: ['x.txt', 'x.txt.new'],
    },
  ],
  ({ change, act, left }) =>
    test(`a file that ${change} between its read and its deletion stays with its new bytes`, async () => {
      // Arrange: an old write time, so that an edit moves it on any disk.
      await using root = await new TemporaryFiles().directory('found-');
      const folder = await realpath(root.path);
      const file = join(folder, 'x.txt');
      await writeFile(file, 'x');
      await utimes(file, 0, 1);
      await using found = await find(file, () => Promise.resolve(undefined));
      await act(file);

      // Act
      const removed = await found?.remove();

      // Assert
      assert.equal(removed, false);
      assert.deepEqual((await readdir(folder)).sort(), left);
      assert.equal(await readFile(file, 'utf8'), 'y');
    }),
);

test('a folder that replaced a file before the look at it is not found, and ends nothing', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('found-');
  const folder = join(await realpath(root.path), 'x.txt');
  await mkdir(folder);

  // Act
  const found = await find(folder, () => Promise.resolve(undefined));

  // Assert
  assert.equal(found, undefined);
});

void test.each(
  [
    { at: 'a named pipe', name: 'pipe', kind: undefined },
    { at: 'a link to a named pipe', name: 'latest', kind: DanglingLink },
  ],
  ({ at, name, kind }) =>
    test(
      `a look at ${at} takes no message of a program that waits to write there`,
      {
        skip: process.platform === 'win32' ? 'Windows has no mkfifo' : false,
      },
      async () => {
        // Arrange: the open of the writer waits for a reader.
        await using root = await new TemporaryFiles().directory('found-');
        const folder = await realpath(root.path);
        const pipe = join(folder, 'pipe');
        await new Command('mkfifo', [pipe], {
          env: process.env,
          clock: globalThis,
        }).run();
        await symlink('pipe', join(folder, 'latest'));
        const written = Promise.allSettled([writeFile(pipe, 'message')]);
        // To open both ends waits for no program, and lets the writer go on.
        const openBothEnds = () =>
          open(pipe, constants.O_RDWR | constants.O_NONBLOCK);
        try {
          // Act
          await using found = await find(join(folder, name), () =>
            Promise.resolve(undefined),
          );

          // Assert: the first reader that the writer meets is this one.
          assert.equal(found?.constructor, kind);
          await using reader = await openBothEnds();
          assert.deepEqual(await written, [
            { status: 'fulfilled', value: undefined },
          ]);
          const { buffer, bytesRead } = await reader.read();
          assert.equal(buffer.toString('utf8', 0, bytesRead), 'message');
        } finally {
          await using _reader = await openBothEnds();
          await written;
        }
      },
    ),
);

test(
  'a named pipe that takes the place of a file between the look and the open is not found, and the open waits for no writer',
  {
    skip: process.platform === 'win32' ? 'Windows has no mkfifo' : false,
  },
  async (t) => {
    // Arrange
    await using root = await new TemporaryFiles().directory('found-', {
      files: { 'x.txt': 'x' },
    });
    const folder = await realpath(root.path);
    const file = join(folder, 'x.txt');
    const pipe = join(folder, 'pipe');
    await new Command('mkfifo', [pipe], {
      env: process.env,
      clock: globalThis,
    }).run();
    // Nothing tells the test of the moment before the open, so the process
    // replaces its own open. One that waits for a writer ends at the signal.
    const looking = new NodeCommand(
      `
      import fs from 'node:fs';
      import { syncBuiltinESMExports } from 'node:module';
      const { open } = fs.promises;
      fs.promises.open = (path, flags) => {
        fs.renameSync(${JSON.stringify(pipe)}, path);
        return open(path, flags);
      };
      syncBuiltinESMExports();
      const { find } = await import(${JSON.stringify(new URL('./found.ts', import.meta.url).href)});
      const found = await find(${JSON.stringify(file)}, async () => undefined);
      process.stdout.write(String(found));
    `,
      { name: 'look at a pipe', env: process.env, clock: globalThis },
    );

    // Act
    const { stdout } = await looking.run({ signal: t.signal });

    // Assert
    assert.equal(stdout, 'undefined');
    assert.deepEqual(await readdir(folder), ['x.txt']);
  },
);

void test.each(
  [
    {
      change: 'a file that is gone at the open and back after it',
      link: false,
      // The open of another path that is not there, so the file is back.
      replace: `
        const { open } = fs.promises;
        fs.promises.open = (path, flags) => open(path + '.gone', flags);
      `,
    },
    {
      change: 'a link that a file replaces before its text is read',
      link: true,
      replace: `
        const { readlink } = fs.promises;
        fs.promises.readlink = (path, options) => {
          fs.rmSync(path);
          fs.writeFileSync(path, 'y');
          return readlink(path, options);
        };
      `,
    },
  ],
  ({ change, link, replace }) =>
    test(`${change} is not found, so the prune decides again`, async (t) => {
      // Arrange: nothing tells the test of a moment inside the look, so the
      // process replaces its own call.
      await using root = await new TemporaryFiles().directory('found-');
      const file = join(await realpath(root.path), 'x.txt');
      if (link) await symlink('nothing', file);
      else await writeFile(file, 'x');
      const looking = new NodeCommand(
        `
        import fs from 'node:fs';
        import { syncBuiltinESMExports } from 'node:module';
        ${replace}
        syncBuiltinESMExports();
        const { find } = await import(${JSON.stringify(new URL('./found.ts', import.meta.url).href)});
        const found = await find(${JSON.stringify(file)}, async () => undefined);
        process.stdout.write(String(found));
      `,
        { name: 'look at a change', env: process.env, clock: globalThis },
      );

      // Act
      const { stdout } = await looking.run({ signal: t.signal });

      // Assert
      assert.equal(stdout, 'undefined');
    }),
);

test('a folder that becomes a link out of the root between the check and the deletion costs no outside file', async () => {
  // Arrange
  await using root = await new TemporaryFiles().directory('found-');
  await using outside = await new TemporaryFiles().directory('outside-', {
    files: { 'x.txt': 'x' },
  });
  const folder = join(await realpath(root.path), 'out');
  const moved = join(root.path, 'was');
  await mkdir(folder);
  await writeFile(join(folder, 'x.txt'), 'x');

  // Act
  const removal = removeIf(join(folder, 'x.txt'), async () => {
    await rename(folder, moved);
    await symlink(outside.path, folder);
    return true;
  });

  // Assert
  await assert.rejects(removal, { code: 'ENOENT', syscall: 'unlink' });
  assert.deepEqual(await readdir(outside.path), ['x.txt']);
  assert.equal(await readFile(join(outside.path, 'x.txt'), 'utf8'), 'x');
  const held = await readdir(moved);
  assert.equal(held.length, 1);
  assert.match(held.join(), /^\.prune-/);
});

test(
  'a link that replaced the one that was read stays with its own bytes, also when both texts read alike as a string',
  {
    skip:
      process.platform === 'linux'
        ? false
        : 'the disk of macOS and of Windows holds no name that is not UTF-8',
  },
  async () => {
    // Arrange
    await using root = await new TemporaryFiles().directory('found-');
    const entry = join(await realpath(root.path), 'latest');
    const mine = Buffer.from('caf\xe9', 'latin1');
    await symlink(mine, entry);
    const found = new DanglingLink({
      entry,
      text: Buffer.from('caf\ufffd'),
      fingerprint: 'that of the target',
    });

    // Act
    const removed = await found.remove();

    // Assert
    assert.equal(removed, false);
    assert.deepEqual(await readlink(entry, { encoding: 'buffer' }), mine);
    assert.deepEqual(await readdir(root.path), ['latest']);
  },
);
