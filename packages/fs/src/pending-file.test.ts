import assert from 'node:assert/strict';
import { createReadStream, createWriteStream } from 'node:fs';
import {
  chmod,
  mkdir,
  readFile,
  readdir,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { basename, join } from 'node:path';
import { createInterface } from 'node:readline';
import { pipeline } from 'node:stream/promises';
import { describe } from 'node:test';
import { setImmediate } from 'node:timers/promises';

import { createClock } from '@sinonjs/fake-timers';

import { test } from '@zukhruf/parameterized-test';

import {
  PendingFile,
  PendingFileWarning,
  TemporaryFiles,
  atomicWrite,
  durableWrite,
  patiently,
} from './index.ts';
import { interpose } from './testing/interpose.ts';

const { real, fakes: disks } = interpose('rename', 'unlink');

/** The warnings of the process about a draft in `folder` while `act` runs. The process also warns for the tests beside this one. */
async function warningsAbout(
  folder: string,
  act: () => Promise<void>,
): Promise<Error[]> {
  const heard: Error[] = [];
  const onWarning = (warning: Error) => {
    if ('detail' in warning && String(warning.detail).includes(folder))
      heard.push(warning);
  };
  process.on('warning', onWarning);
  try {
    await act();
    // process.emitWarning delivers on a nextTick, which runs before this.
    await setImmediate();
    return heard;
  } finally {
    process.off('warning', onWarning);
  }
}

describe('PendingFile', () => {
  test('a stream that fails half way rejects with its error, leaves the path as it was and leaves no draft', async () => {
    // Arrange: the first chunk is longer than the buffer of a write stream, so it is on the disk when the stream fails.
    await using directory = await new TemporaryFiles().directory('zukhruf-fs-');
    const path = join(directory.path, 'rows.jsonl');
    await writeFile(path, 'old');
    const failure = new TypeError('the source failed');
    const seen: { names: string[]; content: string }[] = [];
    async function* rows() {
      yield 'x'.repeat(200_000);
      seen.push({
        names: await readdir(directory.path),
        content: await readFile(path, 'utf8'),
      });
      throw failure;
    }
    const drafts: string[] = [];

    // Act
    const writing = (async () => {
      await using pending = new PendingFile(path, { clock: globalThis });
      drafts.push(basename(pending.draft));
      await pipeline(rows, createWriteStream(pending.draft));
      await pending.replace();
    })();

    // Assert
    await assert.rejects(writing, (error) => error === failure);
    assert.deepEqual(
      seen.map(({ names, content }) => ({ names: names.toSorted(), content })),
      [{ names: ['rows.jsonl', ...drafts], content: 'old' }],
      'While the draft is written, readers must see the old file',
    );
    assert.deepEqual(await readdir(directory.path), ['rows.jsonl']);
    assert.equal(await readFile(path, 'utf8'), 'old');
  });

  test('a file is written from the rows of the file that it replaces', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('zukhruf-fs-');
    const path = join(directory.path, 'rows.txt');
    await writeFile(path, 'one\ntwo\n');
    async function* rows() {
      for await (const row of createInterface({
        input: createReadStream(path),
      }))
        yield `${row.toUpperCase()}\n`;
      yield 'THREE\n';
    }

    // Act
    {
      await using pending = new PendingFile(path, { clock: globalThis });
      await writeFile(pending.draft, rows());
      await pending.replace();
    }

    // Assert
    assert.equal(await readFile(path, 'utf8'), 'ONE\nTWO\nTHREE\n');
    assert.deepEqual(await readdir(directory.path), ['rows.txt']);
  });

  test('two pending files of one path each fill a draft of their own, and the last replacement stays', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('zukhruf-fs-');
    const path = join(directory.path, 'state');
    await using one = new PendingFile(path, { clock: globalThis });
    await using other = new PendingFile(path, { clock: globalThis });
    await writeFile(one.draft, 'one');
    await writeFile(other.draft, 'other');

    // Act
    await one.replace();
    const first = await readFile(path, 'utf8');
    await other.replace();

    // Assert
    assert.deepEqual([first, await readFile(path, 'utf8')], ['one', 'other']);
  });

  test('a replace with no draft rejects with the ENOENT of the rename, and leaves the path as it was', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('zukhruf-fs-');
    const path = join(directory.path, 'state');
    await writeFile(path, 'old');
    await using pending = new PendingFile(path, { clock: globalThis });

    // Act
    const replacing = pending.replace();

    // Assert
    await assert.rejects(replacing, {
      name: 'Error',
      code: 'ENOENT',
      syscall: 'rename',
      path: pending.draft,
      dest: path,
    });
    assert.equal(await readFile(path, 'utf8'), 'old');
  });

  test('a second replace rejects with ENOENT when the draft was not written again, and replaces the path again when it was', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('zukhruf-fs-');
    const path = join(directory.path, 'state');
    await using pending = new PendingFile(path, { clock: globalThis });
    await writeFile(pending.draft, 'first');
    await pending.replace();

    // Act
    const withNoDraft = pending.replace();

    // Assert
    await assert.rejects(withNoDraft, { code: 'ENOENT', syscall: 'rename' });
    assert.equal(await readFile(path, 'utf8'), 'first');

    // Act
    await writeFile(pending.draft, 'second');
    await pending.replace();

    // Assert
    assert.equal(await readFile(path, 'utf8'), 'second');
  });

  test('a disposal after replace leaves the new file, and removes a draft that was written after it', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('zukhruf-fs-');
    const path = join(directory.path, 'state');

    // Act
    {
      await using pending = new PendingFile(path, { clock: globalThis });
      await writeFile(pending.draft, 'new');
      await pending.replace();
      await writeFile(pending.draft, 'never moved');
    }

    // Assert
    assert.deepEqual(await readdir(directory.path), ['state']);
    assert.equal(await readFile(path, 'utf8'), 'new');
  });

  test('a disposal with no draft written, also below a path that is a file, changes nothing and does not reject', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('zukhruf-fs-');
    const path = join(directory.path, 'state');
    await writeFile(path, 'old');

    // Act
    await new PendingFile(path, { clock: globalThis })[Symbol.asyncDispose]();
    await new PendingFile(join(path, 'below-a-file'), { clock: globalThis })[
      Symbol.asyncDispose
    ]();

    // Assert
    assert.deepEqual(await readdir(directory.path), ['state']);
    assert.equal(await readFile(path, 'utf8'), 'old');
  });

  test(
    'a replace in a folder that became read-only rejects with the EACCES of the rename, not with that of the removal, and the draft stays with a PendingFileWarning that names it',
    {
      skip:
        process.platform === 'win32' || process.getuid?.() === 0
          ? 'chmod does not refuse a folder on Windows or for root'
          : false,
    },
    async () => {
      // Arrange
      await using directory = await new TemporaryFiles().directory(
        'zukhruf-fs-',
      );
      const path = join(directory.path, 'state');
      await writeFile(path, 'old');
      const pending = new PendingFile(path, { clock: globalThis });
      await writeFile(pending.draft, 'new');
      await chmod(directory.path, 0o500);
      try {
        // Act
        const warnings = await warningsAbout(directory.path, async () => {
          const writing = (async () => {
            await using file = pending;
            await file.replace();
          })();

          // Assert: a SuppressedError has another name and no code.
          await assert.rejects(writing, {
            name: 'Error',
            code: 'EACCES',
            syscall: 'rename',
            path: pending.draft,
            dest: path,
          });
        });
        const [warning] = warnings;
        assert.equal(warnings.length, 1);
        assert.ok(warning instanceof PendingFileWarning);
        assert.deepEqual(
          Object.assign({}, warning, { message: warning.message }),
          {
            name: 'PendingFileWarning',
            code: 'ZUKHRUF_FS_PENDING_FILE_REMOVE_FAILED',
            detail: `draft: ${pending.draft}`,
            message: `The removal of the draft failed, and the draft stays: EACCES: permission denied, unlink '${pending.draft}'`,
          },
        );
        assert.partialDeepStrictEqual(Object.assign({}, warning.cause), {
          code: 'EACCES',
          syscall: 'unlink',
          path: pending.draft,
        });
        assert.deepEqual((await readdir(directory.path)).toSorted(), [
          'state',
          basename(pending.draft),
        ]);
        assert.equal(await readFile(path, 'utf8'), 'old');
      } finally {
        await chmod(directory.path, 0o700);
      }
    },
  );

  void test.each(
    [
      {
        what: 'after a replace',
        name: 'state',
        write: async (pending: PendingFile) => {
          await writeFile(pending.draft, 'new');
          await pending.replace();
        },
      },
      { what: 'of a draft that nobody wrote', name: 'state' },
      { what: 'below a path that is a file', name: 'file/state' },
      { what: 'of a name that is too long', name: 'x'.repeat(250) },
      { what: 'below a loop of symbolic links', name: 'loop/state' },
      { what: 'of a name with a null byte', name: 'null\0byte' },
    ],
    ({ what, name, write }) =>
      test(
        `a disposal ${what} finds no draft and emits no warning`,
        {
          skip:
            process.platform === 'win32' && name.startsWith('loop')
              ? 'Windows makes a symbolic link only for some users'
              : false,
        },
        async () => {
          // Arrange
          await using directory = await new TemporaryFiles().directory(
            'zukhruf-fs-',
            { files: { file: 'old' } },
          );
          if (name.startsWith('loop'))
            await symlink('loop', join(directory.path, 'loop'));
          const pending = new PendingFile(join(directory.path, name), {
            clock: globalThis,
          });
          await write?.(pending);

          // Act
          const warnings = await warningsAbout(directory.path, () =>
            pending[Symbol.asyncDispose](),
          );

          // Assert
          assert.deepEqual(warnings, []);
        },
      ),
  );

  test('a disposal that a read-only file system refuses emits no warning when no draft was written', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('zukhruf-fs-');
    const pending = new PendingFile(join(directory.path, 'state'), {
      clock: globalThis,
    });
    const readOnly = Object.assign(new Error('EROFS: read-only file system'), {
      code: 'EROFS',
    });

    // Act
    const warnings = await warningsAbout(directory.path, () =>
      disks.run({ unlink: () => Promise.reject(readOnly) }, () =>
        pending[Symbol.asyncDispose](),
      ),
    );

    // Assert
    assert.deepEqual(warnings, []);
  });

  test('a disposal that a read-only file system refuses emits one PendingFileWarning with the EROFS as its cause when the draft is there', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('zukhruf-fs-');
    const pending = new PendingFile(join(directory.path, 'state'), {
      clock: globalThis,
    });
    await writeFile(pending.draft, 'new');
    const readOnly = Object.assign(new Error('EROFS: read-only file system'), {
      code: 'EROFS',
    });

    // Act
    const warnings = await warningsAbout(directory.path, () =>
      disks.run({ unlink: () => Promise.reject(readOnly) }, () =>
        pending[Symbol.asyncDispose](),
      ),
    );

    // Assert
    const [warning] = warnings;
    assert.equal(warnings.length, 1);
    assert.ok(warning instanceof PendingFileWarning);
    assert.equal(warning.detail, `draft: ${pending.draft}`);
    assert.equal(warning.cause, readOnly);
  });

  test('a disposal of a draft that is a folder with a file in it keeps both, does not reject, and emits one PendingFileWarning that names it', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('zukhruf-fs-');
    const pending = new PendingFile(join(directory.path, 'state'), {
      clock: globalThis,
    });
    await mkdir(pending.draft);
    await writeFile(join(pending.draft, 'part'), 'kept');

    // Act
    const warnings = await warningsAbout(directory.path, () =>
      pending[Symbol.asyncDispose](),
    );

    // Assert
    const [warning] = warnings;
    assert.equal(await readFile(join(pending.draft, 'part'), 'utf8'), 'kept');
    assert.equal(warnings.length, 1);
    assert.ok(warning instanceof PendingFileWarning);
    assert.equal(warning.detail, `draft: ${pending.draft}`);
  });

  void test.each(
    [
      {
        what: 'a replace that is refused for a moment waits on the clock that the caller gives, and then moves the draft',
        act: (pending: PendingFile) => pending.replace(),
        content: 'new',
      },
      {
        what: 'a disposal that is refused for a moment waits on the clock that the caller gives, and then removes the draft',
        act: (pending: PendingFile) => pending[Symbol.asyncDispose](),
        content: 'old',
      },
    ],
    ({ what, act, content }) =>
      test(
        `on Windows, ${what}`,
        {
          skip:
            process.platform === 'win32'
              ? false
              : 'Only Windows refuses a file for a moment',
        },
        async () => {
          // Arrange: another program holds the file open for the first 500 ms of the clock.
          await using directory = await new TemporaryFiles().directory(
            'zukhruf-fs-',
          );
          const path = join(directory.path, 'state');
          await writeFile(path, 'old');
          const clock = createClock();
          const pending = new PendingFile(path, { clock });
          await writeFile(pending.draft, 'new');
          const passed: number[] = [];
          // The real disk of a Windows machine can refuse the file too. That
          // refusal lasts real time, so the fake waits it out on the real clock.
          const refusedAtFirst = async (operation: () => Promise<void>) => {
            if (clock.now < 500)
              throw Object.assign(new Error('EPERM: refused'), {
                code: 'EPERM',
              });
            passed.push(clock.now);
            await patiently(operation, { clock: globalThis });
          };
          const disk = {
            rename: (...args: Parameters<typeof real.rename>) =>
              refusedAtFirst(() => real.rename(...args)),
            unlink: (...args: Parameters<typeof real.unlink>) =>
              refusedAtFirst(() => real.unlink(...args)),
          };

          // Act
          const acting = disks.run(disk, () => act(pending));
          await clock.tickAsync(2000);
          await acting;

          // Assert: a wait on another clock would try again only after the 2 seconds.
          const [at = NaN] = passed;
          assert.ok(at <= 600, `The disk let it pass at ${at} ms of the clock`);
          assert.deepEqual(await readdir(directory.path), ['state']);
          assert.equal(await readFile(path, 'utf8'), content);
        },
      ),
  );

  void test.each([atomicWrite, durableWrite], (write) =>
    test(`${write.name} below a path that is a file rejects with the ENOTDIR of its write, not with that of the removal`, async () => {
      // Arrange
      await using directory = await new TemporaryFiles().directory(
        'zukhruf-fs-',
      );
      const file = join(directory.path, 'file');
      await writeFile(file, 'old');

      // Act
      const writing = write(join(file, 'state'), 'new', { clock: globalThis });

      // Assert
      await assert.rejects(writing, {
        name: 'Error',
        code: 'ENOTDIR',
        syscall: 'open',
      });
      assert.deepEqual(await readdir(directory.path), ['file']);
      assert.equal(await readFile(file, 'utf8'), 'old');
    }),
  );

  void test.each([atomicWrite, durableWrite], (write) =>
    test(`${write.name} to a path with a null byte rejects with ERR_INVALID_ARG_VALUE and emits no warning`, async () => {
      // Arrange
      await using directory = await new TemporaryFiles().directory(
        'zukhruf-fs-',
      );
      const path = join(directory.path, 'null\0byte');

      // Act
      const warnings = await warningsAbout(directory.path, () =>
        assert.rejects(write(path, 'new', { clock: globalThis }), {
          code: 'ERR_INVALID_ARG_VALUE',
        }),
      );

      // Assert
      assert.deepEqual(warnings, []);
    }),
  );
});
