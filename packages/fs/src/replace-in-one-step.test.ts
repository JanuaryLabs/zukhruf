import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
// The default export is the module object itself; syncBuiltinESMExports copies
// a function replaced on it to the named exports that the writers import.
import fsPromises, {
  chmod,
  mkdir,
  readFile,
  readdir,
  stat,
  writeFile,
} from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { dirname, join } from 'node:path';
import { describe } from 'node:test';

import { test } from '@zukhruf/parameterized-test';

import { atomicWrite } from './atomic-write.ts';
import { durableWrite } from './durable-write.ts';
import { TemporaryFiles } from './temporary-files.ts';

const real = { open: fsPromises.open, rename: fsPromises.rename };

type Disk = Partial<typeof real>;

// The tests of a file run at the same time (ADR 0026 of @zukhruf/nx), so a
// function of node:fs/promises is replaced once, for the whole process, by one
// that calls the fake of the onDisk scope it runs in, or the real function
// outside any. A fake that reaches the disk calls `real`, since the named
// exports lead back to the fake.
const disks = new AsyncLocalStorage<Disk>();
Object.assign(fsPromises, {
  open: (...args: Parameters<typeof real.open>) =>
    (disks.getStore()?.open ?? real.open)(...args),
  rename: (...args: Parameters<typeof real.rename>) =>
    (disks.getStore()?.rename ?? real.rename)(...args),
});
syncBuiltinESMExports();

/** Runs `scope` on `disk`: its fakes answer the calls of `scope`, and of each callback and promise started in it. */
function onDisk<T>(disk: Disk, scope: () => T): T {
  return disks.run(disk, scope);
}

type DiskEvent =
  | { op: 'write' | 'sync'; path: string }
  | { op: 'rename'; from: string; to: string };

/**
 * Records what this process asks the operating system to write and make
 * durable, by faking node:fs/promises `open` (and each handle's `writeFile`
 * and `sync`) and `rename`. It pins those Node APIs: an equivalent call such
 * as `fs.fsync(fd)` would not be seen. Every call still reaches the real disk.
 * One of three copies, with the tests of @zukhruf/fencing and @zukhruf/election.
 * The election ledger records them (packages/election/docs/copied-code.md).
 */
function recordDiskWrites() {
  const events: DiskEvent[] = [];
  return {
    events,
    /** The rename that put a new file into `directory`, and where it sits among the events. */
    replacementIn(directory: string) {
      const index = events.findIndex(
        (event) => event.op === 'rename' && dirname(event.to) === directory,
      );
      const event = events[index];
      assert.ok(
        event?.op === 'rename',
        'The file must be replaced in one step',
      );
      return { index, from: event.from, to: event.to };
    },
    async open(...args: Parameters<typeof real.open>) {
      const handle = await real.open(...args);
      const path = String(args[0]);
      const writeFile = handle.writeFile.bind(handle);
      const sync = handle.sync.bind(handle);
      handle.writeFile = async (...data: Parameters<typeof writeFile>) => {
        events.push({ op: 'write', path });
        return writeFile(...data);
      };
      handle.sync = async () => {
        events.push({ op: 'sync', path });
        return sync();
      };
      return handle;
    },
    async rename(...[from, to]: Parameters<typeof real.rename>) {
      events.push({ op: 'rename', from: String(from), to: String(to) });
      return real.rename(from, to);
    },
  };
}

/** Makes `sync` fail with `code`, as a file system would, on every handle opened at a path that `refused` matches. */
function refuseSync(refused: (path: string) => boolean, code: string) {
  return {
    async open(...args: Parameters<typeof real.open>) {
      const handle = await real.open(...args);
      if (refused(String(args[0]))) {
        handle.sync = async () => {
          throw Object.assign(new Error(`${code}: fsync failed`), {
            code,
            syscall: 'fsync',
          });
        };
      }
      return handle;
    },
  };
}

const neverOnWindows = {
  skip:
    process.platform === 'win32' ? 'Windows never syncs a directory' : false,
};

const posixModesOnly = {
  skip:
    process.platform === 'win32'
      ? 'Windows keeps only a read-only flag, not POSIX mode bits'
      : false,
};

const modeOf = async (path: string) => (await stat(path)).mode & 0o777;

const writers = [
  ['an atomic write', atomicWrite],
  ['a durable write', durableWrite],
] as const;

describe('A replacement in one step', () => {
  test('an atomic write that cannot replace the path leaves no draft and leaves the path as it was', async () => {
    // Arrange: a directory with content sits at the path, so the rename fails after the draft exists.
    await using directory = await new TemporaryFiles().directory('zukhruf-fs-');
    const path = join(directory.path, 'queue');
    await mkdir(path);
    await writeFile(join(path, 'kept'), 'old');

    // Act
    const writing = atomicWrite(path, 'first\n', { clock: globalThis });

    // Assert
    await assert.rejects(writing, { code: 'EISDIR' });
    assert.deepEqual(
      await readdir(directory.path),
      ['queue'],
      'A failed write must not leave its draft',
    );
    assert.equal(await readFile(join(path, 'kept'), 'utf8'), 'old');
  });

  test('a durable write that cannot replace the path leaves no draft and leaves the path as it was', async () => {
    // Arrange: a directory with content sits at the path, so the rename fails after the draft exists.
    await using directory = await new TemporaryFiles().directory('zukhruf-fs-');
    const path = join(directory.path, 'counter');
    await mkdir(path);
    await writeFile(join(path, 'kept'), 'old');

    // Act
    const writing = durableWrite(path, '42', { clock: globalThis });

    // Assert
    await assert.rejects(writing, { code: 'EISDIR' });
    assert.deepEqual(
      await readdir(directory.path),
      ['counter'],
      'A failed write must not leave its draft',
    );
    assert.equal(await readFile(join(path, 'kept'), 'utf8'), 'old');
  });

  test('a durable write that cannot sync its draft rejects, leaves no draft, and keeps the old content', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('zukhruf-fs-');
    const path = join(directory.path, 'counter');
    await writeFile(path, '41');
    const disk = refuseSync((opened) => opened !== directory.path, 'EIO');

    // Act
    const writing = onDisk(disk, () =>
      durableWrite(path, '42', { clock: globalThis }),
    );

    // Assert
    await assert.rejects(writing, { code: 'EIO' });
    assert.deepEqual(await readdir(directory.path), ['counter']);
    assert.equal(await readFile(path, 'utf8'), '41');
  });

  test('an atomic write puts the new content in place with one rename of a draft beside the path', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('zukhruf-fs-');
    const path = join(directory.path, 'queue');
    await writeFile(path, 'first\n');
    const disk = recordDiskWrites();

    // Act
    await onDisk(disk, () =>
      atomicWrite(path, 'first\nsecond\n', { clock: globalThis }),
    );

    // Assert
    const replacement = disk.replacementIn(directory.path);
    assert.equal(replacement.to, path);
    assert.equal(dirname(replacement.from), directory.path);
    assert.equal(await readFile(path, 'utf8'), 'first\nsecond\n');
    assert.deepEqual(await readdir(directory.path), ['queue']);
  });

  test('a durable write writes and syncs its draft before the rename that puts it in place', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('zukhruf-fs-');
    const path = join(directory.path, 'counter');
    await writeFile(path, '41');
    const disk = recordDiskWrites();

    // Act
    await onDisk(disk, () => durableWrite(path, '42', { clock: globalThis }));

    // Assert: content first, then its sync, then the one-step replacement.
    const replacement = disk.replacementIn(directory.path);
    const before = disk.events.slice(0, replacement.index);
    const written = before.findIndex(
      (event) => event.op === 'write' && event.path === replacement.from,
    );
    const synced = before.findIndex(
      (event) => event.op === 'sync' && event.path === replacement.from,
    );
    assert.equal(replacement.to, path);
    assert.ok(written >= 0, 'The draft must be written');
    assert.ok(
      synced > written,
      'The draft must reach the disk after it is written and before it replaces the old file',
    );
    assert.equal(await readFile(path, 'utf8'), '42');
  });

  test(
    'a durable write syncs the directory after the rename, so a power loss cannot undo it',
    { ...neverOnWindows },
    async () => {
      // Arrange
      await using directory = await new TemporaryFiles().directory(
        'zukhruf-fs-',
      );
      const path = join(directory.path, 'counter');
      const disk = recordDiskWrites();

      // Act
      await onDisk(disk, () => durableWrite(path, '42', { clock: globalThis }));

      // Assert
      const replacement = disk.replacementIn(directory.path);
      assert.ok(
        disk.events
          .slice(replacement.index + 1)
          .some(
            (event) => event.op === 'sync' && event.path === directory.path,
          ),
        'The directory that holds the replacement must reach the disk after the rename',
      );
    },
  );

  void test.each(
    [
      ['EINVAL', 'writes'],
      ['ENOTSUP', 'writes'],
      ['EIO', 'fails'],
    ] as const,
    ([code, outcome]) =>
      test(
        `a directory sync that fails with ${code} ${outcome === 'writes' ? 'still completes the durable write' : 'fails the durable write'}`,
        { ...neverOnWindows },
        async () => {
          // Arrange: a file system whose directories answer fsync with `code`.
          await using directory = await new TemporaryFiles().directory(
            'zukhruf-fs-',
          );
          const path = join(directory.path, 'counter');
          const disk = refuseSync((opened) => opened === directory.path, code);

          // Act
          const writing = onDisk(disk, () =>
            durableWrite(path, '42', { clock: globalThis }),
          );

          // Assert: a file system that cannot sync directories still works; a disk error does not pass silently.
          if (outcome === 'writes') {
            await writing;
            assert.equal(await readFile(path, 'utf8'), '42');
          } else {
            await assert.rejects(writing, { code });
          }
        },
      ),
  );

  void test.each(writers, ([writer, write]) =>
    test(`${writer} puts bytes at the path byte for byte`, async () => {
      // Arrange: bytes that are not valid UTF-8, so a text round trip would change them.
      await using directory = await new TemporaryFiles().directory(
        'zukhruf-fs-',
      );
      const fromArray = join(directory.path, 'array');
      const fromBuffer = join(directory.path, 'buffer');
      const bytes = new Uint8Array([0x00, 0xff, 0xc3, 0x28, 0x0a, 0x80]);

      // Act
      await write(fromArray, bytes, { clock: globalThis });
      await write(fromBuffer, Buffer.from(bytes), { clock: globalThis });

      // Assert
      assert.deepEqual(new Uint8Array(await readFile(fromArray)), bytes);
      assert.deepEqual(new Uint8Array(await readFile(fromBuffer)), bytes);
    }),
  );
  void test.each(writers, ([writer, write]) =>
    test(
      `${writer} with a mode gives the draft that mode before the rename, also over a file with another mode`,
      { ...posixModesOnly },
      async () => {
        // Arrange: an old file that others can read, and a recorder of the draft's mode at the rename.
        await using directory = await new TemporaryFiles().directory(
          'zukhruf-fs-',
        );
        const path = join(directory.path, 'secret');
        await writeFile(path, 'old');
        await chmod(path, 0o644);
        const draftModes: number[] = [];
        const disk = {
          async rename(...[from, to]: Parameters<typeof real.rename>) {
            draftModes.push(await modeOf(String(from)));
            return real.rename(from, to);
          },
        };

        // Act
        await onDisk(disk, () =>
          write(path, 'new', { clock: globalThis, mode: 0o600 }),
        );

        // Assert: a mode set only after the rename would leave the new content readable for a moment.
        assert.deepEqual(draftModes, [0o600]);
        assert.equal(await modeOf(path), 0o600);
        assert.equal(await readFile(path, 'utf8'), 'new');
      },
    ),
  );
  void test.each(writers, ([writer, write]) =>
    test(
      `${writer} with a mode gives the file that mode whatever the process umask takes away`,
      { ...posixModesOnly },
      async () => {
        // Arrange: write bits for the group and others, which the usual umask 022 takes from a new file.
        await using directory = await new TemporaryFiles().directory(
          'zukhruf-fs-',
        );
        const path = join(directory.path, 'shared');

        // Act
        await write(path, 'new', { clock: globalThis, mode: 0o666 });

        // Assert
        assert.equal(await modeOf(path), 0o666);
      },
    ),
  );
  void test.each(writers, ([writer, write]) =>
    test(
      `${writer} without a mode gives the file the mode that writeFile gives a new file`,
      { ...posixModesOnly },
      async () => {
        // Arrange: a file that writeFile creates, so its mode comes from the process umask.
        await using directory = await new TemporaryFiles().directory(
          'zukhruf-fs-',
        );
        const reference = join(directory.path, 'reference');
        await writeFile(reference, 'x');
        const path = join(directory.path, 'plain');

        // Act
        await write(path, 'x', { clock: globalThis });

        // Assert
        assert.equal(await modeOf(path), await modeOf(reference));
      },
    ),
  );
});
