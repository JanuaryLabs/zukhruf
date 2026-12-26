import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile, readdir, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import { describe } from 'node:test';
import { setImmediate } from 'node:timers/promises';

import { test } from '@zukhruf/parameterized-test';

import { createExclusive } from './create-exclusive.ts';
import { CreateExclusiveWarning } from './index.ts';
import { TemporaryFiles } from './temporary-files.ts';
import { interpose } from './testing/interpose.ts';

const { real, fakes: disks } = interpose(
  'writeFile',
  'link',
  'unlink',
  'lstat',
);

/** Records each `link` with the content its source holds at that moment; every link still reaches the disk. */
function recordLinks() {
  const links: { from: string; to: string; content: string }[] = [];
  return {
    links,
    async link(...[from, to]: Parameters<typeof real.link>) {
      links.push({
        from: String(from),
        to: String(to),
        content: await readFile(from, 'utf8'),
      });
      return real.link(from, to);
    },
  };
}

/** The error of a `syscall` that the disk fails with `code`. */
function diskFailure(code: string, syscall: string) {
  return Object.assign(new Error(`${code}: ${syscall} failed`), {
    code,
    syscall,
  });
}

/** Makes every `link` fail with `code`, as a full or broken disk would. */
function failLink(code: string) {
  return {
    async link() {
      throw diskFailure(code, 'link');
    },
  };
}

/** Records each CreateExclusiveWarning of the creates that run on `disk`, until its disposal. */
function recordWarnings(disk: object) {
  const warnings: Error[] = [];
  // The process's warnings also hold those of the tests beside it.
  // process.emitWarning delivers on a nextTick armed in the context of its
  // caller, so a warning of a create is heard in the disk scope of its test.
  const onWarning = (warning: Error) => {
    if (disks.getStore() === disk && warning.name === 'CreateExclusiveWarning')
      warnings.push(warning);
  };
  process.on('warning', onWarning);
  return {
    /** The warnings of the creates that have settled. */
    async heard() {
      // The nextTick of process.emitWarning runs before this.
      await setImmediate();
      return warnings;
    },
    [Symbol.dispose]() {
      process.off('warning', onWarning);
    },
  };
}

/** Refuses each write, link and removal with `EROFS`, as a read-only file system does, which refuses a removal before it looks for the file. */
function readOnlyDisk() {
  const refuse = (syscall: string) => async () => {
    throw Object.assign(new Error('EROFS: read-only file system'), {
      code: 'EROFS',
      syscall,
    });
  };
  return {
    writeFile: refuse('open'),
    link: refuse('link'),
    unlink: refuse('unlink'),
  };
}

/**
 * Runs `createExclusive` in a new process whose files may grow to one block
 * (RLIMIT_FSIZE, set by `ulimit -f 1`), so the write of a larger content puts
 * its first block on the disk and then fails, as a disk that fills up halfway
 * does. Node ignores SIGXFSZ, so the write rejects with EFBIG instead of
 * killing the process. Resolves with what the caller of the create saw.
 */
async function createExclusiveUnderFileSizeLimit(
  path: string,
  content: string,
): Promise<unknown> {
  const creator = spawn(
    'sh',
    [
      '-c',
      'ulimit -f 1 && exec "$0" "$@"',
      process.execPath,
      '--input-type=module',
      '--eval',
      `
        import { createExclusive } from ${JSON.stringify(new URL('./create-exclusive.ts', import.meta.url).href)};
        try {
          const created = await createExclusive(${JSON.stringify(path)}, ${JSON.stringify(content)}, { clock: globalThis });
          console.log(JSON.stringify({ created }));
        } catch (error) {
          const { name, code, syscall } = error;
          console.log(JSON.stringify({ rejected: { name, code, syscall } }));
        }
      `,
    ],
    { stdio: ['ignore', 'pipe', 'inherit'] },
  );
  const closed: Promise<unknown[]> = once(creator, 'close');
  const [output, [code]] = await Promise.all([text(creator.stdout), closed]);
  assert.equal(code, 0, 'The creating process must exit cleanly');
  return JSON.parse(output);
}

/** Makes every `writeFile` put half of its content on the disk and then fail with `code`, as a disk that fills up halfway would. */
function failWriteHalfway(code: string) {
  const failure = diskFailure(code, 'write');
  return {
    failure,
    async writeFile(...[path, content]: Parameters<typeof real.writeFile>) {
      if (typeof content !== 'string')
        throw new TypeError('This fake writes only text.');
      await real.writeFile(path, content.slice(0, content.length / 2));
      throw failure;
    },
  };
}

describe('createExclusive', () => {
  void test.each([undefined, 'pid 1'], (before) =>
    test(
      `a write of the draft that fails halfway rejects with that error, leaves no draft and ${before === undefined ? 'creates no file' : 'keeps the file that is there'}`,
      {
        skip:
          process.platform === 'win32' &&
          'Windows has no ulimit to limit the size of a file',
      },
      async () => {
        // Arrange
        await using directory = await new TemporaryFiles().directory(
          'zukhruf-fs-',
        );
        const path = join(directory.path, 'job.lock');
        if (before !== undefined) await writeFile(path, before);

        // Act
        const outcome = await createExclusiveUnderFileSizeLimit(
          path,
          'pid 4242\n'.repeat(1_000),
        );

        // Assert
        assert.deepEqual(outcome, {
          rejected: { name: 'Error', code: 'EFBIG', syscall: 'write' },
        });
        assert.deepEqual(
          await readdir(directory.path),
          before === undefined ? [] : ['job.lock'],
          'A failed create must not create the file nor leave its draft',
        );
        if (before !== undefined) {
          assert.equal(await readFile(path, 'utf8'), before);
        }
      },
    ),
  );

  test('a write of the draft that fails halfway, when the draft cannot be removed either, rejects with a SuppressedError of the failed removal over the failed write', async () => {
    // Arrange: a broken disk refuses the removal of the draft too.
    await using directory = await new TemporaryFiles().directory('zukhruf-fs-');
    const path = join(directory.path, 'job.lock');
    const disk = failWriteHalfway('EIO');
    const removal = diskFailure('EIO', 'unlink');

    // Act
    const creating = disks.run(
      {
        ...disk,
        async unlink() {
          throw removal;
        },
      },
      () =>
        createExclusive(path, 'pid 4242\n'.repeat(1_000), {
          clock: globalThis,
        }),
    );

    // Assert
    await assert.rejects(creating, (error) => {
      assert.ok(error instanceof SuppressedError);
      assert.equal(error.error, removal);
      assert.equal(error.suppressed, disk.failure);
      return true;
    });
  });

  test('a create whose draft cannot be removed afterwards still resolves true, and the failed removal is a CreateExclusiveWarning with its code, the draft and the failure as its cause', async () => {
    // Arrange: the disk refuses the removal of the draft after the link.
    await using directory = await new TemporaryFiles().directory('zukhruf-fs-');
    const path = join(directory.path, 'job.lock');
    const removal = diskFailure('EIO', 'unlink');
    const disk = {
      async unlink() {
        throw removal;
      },
    };
    using warnings = recordWarnings(disk);

    // Act
    const created = await disks.run(disk, () =>
      createExclusive(path, 'pid 4242', { clock: globalThis }),
    );

    // Assert
    assert.equal(created, true);
    const heard = await warnings.heard();
    assert.equal(heard.length, 1, 'The failed removal must warn once');
    const [warning] = heard;
    assert.ok(warning instanceof CreateExclusiveWarning);
    const [draft] = (await readdir(directory.path)).filter(
      (name) => name !== 'job.lock',
    );
    if (draft === undefined)
      throw new Error('The draft that the disk refused to remove stays');
    assert.deepEqual(Object.assign({}, warning, { message: warning.message }), {
      name: 'CreateExclusiveWarning',
      code: 'ZUKHRUF_FS_DRAFT_REMOVE_FAILED',
      detail: `draft: ${join(directory.path, draft)}`,
      message:
        'The removal of the draft failed, and the draft stays: EIO: unlink failed',
    });
    assert.equal(warning.cause, removal);
  });

  test('a create that finds a file and whose draft cannot be removed still resolves false, and the failed removal is the cause of one CreateExclusiveWarning', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('zukhruf-fs-');
    const path = join(directory.path, 'job.lock');
    await writeFile(path, 'pid 1');
    const removal = diskFailure('EIO', 'unlink');
    const disk = {
      async unlink() {
        throw removal;
      },
    };
    using warnings = recordWarnings(disk);

    // Act
    const created = await disks.run(disk, () =>
      createExclusive(path, 'pid 2', { clock: globalThis }),
    );

    // Assert
    assert.equal(created, false);
    const causes = (await warnings.heard()).map(({ cause }) => cause);
    assert.equal(causes.length, 1, 'The failed removal must warn once');
    assert.equal(causes[0], removal);
  });

  test('a link that fails for a reason other than an existing file rejects with that error and leaves no draft', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('zukhruf-fs-');
    const path = join(directory.path, 'job.lock');
    const disk = failLink('EIO');

    // Act
    const creating = disks.run(disk, () =>
      createExclusive(path, 'pid 4242', { clock: globalThis }),
    );

    // Assert
    await assert.rejects(creating, { code: 'EIO' });
    assert.deepEqual(
      await readdir(directory.path),
      [],
      'A failed create must not leave its draft',
    );
  });

  test('a create at a path that cannot hold a draft rejects with the error of its write, not with a SuppressedError', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('zukhruf-fs-');
    const file = join(directory.path, 'file');
    await writeFile(file, 'content');
    const clock = globalThis;

    // Act
    const inNoFolder = createExclusive(
      join(directory.path, 'no-folder', 'job.lock'),
      'pid 1',
      { clock },
    );
    const throughFile = createExclusive(join(file, 'job.lock'), 'pid 1', {
      clock,
    });
    const nameTooLong = createExclusive(
      join(directory.path, 'n'.repeat(300)),
      'pid 1',
      { clock },
    );

    // Assert
    await Promise.all([
      assert.rejects(inNoFolder, { code: 'ENOENT', syscall: 'open' }),
      assert.rejects(throughFile, { code: 'ENOTDIR', syscall: 'open' }),
      assert.rejects(nameTooLong, { code: 'ENAMETOOLONG', syscall: 'open' }),
    ]);
  });

  void test.each(
    [
      {
        what: 'below a loop of symbolic links',
        name: 'loop/job.lock',
        disk: {},
        rejection: { name: 'Error', code: 'ELOOP', syscall: 'open' },
      },
      {
        what: 'at a name with a null byte',
        name: 'null\0byte',
        disk: {},
        rejection: { name: 'TypeError', code: 'ERR_INVALID_ARG_VALUE' },
      },
      {
        what: 'on a read-only file system',
        name: 'job.lock',
        disk: readOnlyDisk(),
        rejection: { name: 'Error', code: 'EROFS', syscall: 'open' },
      },
    ],
    ({ what, name, disk, rejection }) =>
      test(
        `a create ${what} rejects with the error of its write, not with a SuppressedError, and emits no warning`,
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
          );
          if (name.startsWith('loop'))
            await symlink('loop', join(directory.path, 'loop'));
          using warnings = recordWarnings(disk);

          // Act
          const creating = disks.run(disk, () =>
            createExclusive(join(directory.path, name), 'pid 1', {
              clock: globalThis,
            }),
          );

          // Assert
          await assert.rejects(creating, rejection);
          assert.deepEqual(await warnings.heard(), []);
        },
      ),
  );

  test('a create on a file system that becomes read-only after the write of the draft rejects with a SuppressedError of the failed removal over the failed link, and the draft stays', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('zukhruf-fs-');
    const { link, unlink } = readOnlyDisk();

    // Act
    const creating = disks.run({ link, unlink }, () =>
      createExclusive(join(directory.path, 'job.lock'), 'pid 1', {
        clock: globalThis,
      }),
    );

    // Assert
    await assert.rejects(creating, {
      name: 'SuppressedError',
      error: Object.assign(new Error('EROFS: read-only file system'), {
        code: 'EROFS',
        syscall: 'unlink',
      }),
      suppressed: Object.assign(new Error('EROFS: read-only file system'), {
        code: 'EROFS',
        syscall: 'link',
      }),
    });
    const names = await readdir(directory.path);
    assert.equal(names.length, 1);
    assert.match(names[0] ?? '', /^job\.lock\..+\.tmp$/);
  });

  test('a create whose draft is gone when its removal is refused resolves true and emits no warning', async () => {
    // Arrange: another program removes the draft, and the disk refuses the removal.
    await using directory = await new TemporaryFiles().directory('zukhruf-fs-');
    const disk = {
      async unlink(...[draft]: Parameters<typeof real.unlink>) {
        await real.unlink(draft);
        throw diskFailure('EIO', 'unlink');
      },
    };
    using warnings = recordWarnings(disk);

    // Act
    const created = await disks.run(disk, () =>
      createExclusive(join(directory.path, 'job.lock'), 'pid 1', {
        clock: globalThis,
      }),
    );

    // Assert
    assert.equal(created, true);
    assert.deepEqual(await warnings.heard(), []);
    assert.deepEqual(await readdir(directory.path), ['job.lock']);
  });

  test('a create whose link and removal fail and whose draft cannot be looked up rejects with a SuppressedError of the failed removal, not of the failed lookup', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('zukhruf-fs-');
    const linking = diskFailure('EROFS', 'link');
    const removal = diskFailure('EROFS', 'unlink');
    const disk = {
      async link() {
        throw linking;
      },
      async unlink() {
        throw removal;
      },
      async lstat() {
        throw diskFailure('EACCES', 'lstat');
      },
    };

    // Act
    const creating = disks.run(disk, () =>
      createExclusive(join(directory.path, 'job.lock'), 'pid 1', {
        clock: globalThis,
      }),
    );

    // Assert
    await assert.rejects(creating, (error) => {
      assert.ok(error instanceof SuppressedError);
      assert.equal(error.error, removal);
      assert.equal(error.suppressed, linking);
      return true;
    });
  });

  test('a failed create whose draft cannot be removed tells it in its SuppressedError alone, and emits no warning', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('zukhruf-fs-');
    const removal = diskFailure('EIO', 'unlink');
    const disk = {
      ...failLink('EIO'),
      async unlink() {
        throw removal;
      },
    };
    using warnings = recordWarnings(disk);

    // Act
    const creating = disks.run(disk, () =>
      createExclusive(join(directory.path, 'job.lock'), 'pid 1', {
        clock: globalThis,
      }),
    );

    // Assert
    await assert.rejects(creating, { name: 'SuppressedError', error: removal });
    assert.deepEqual(await warnings.heard(), []);
  });

  test('no draft stays in the directory, whether the file was created or already there', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('zukhruf-fs-');
    const path = join(directory.path, 'job.lock');

    // Act
    const first = await createExclusive(path, 'pid 1', { clock: globalThis });
    const second = await createExclusive(path, 'pid 2', {
      clock: globalThis,
    });

    // Assert
    assert.deepEqual([first, second], [true, false]);
    assert.deepEqual(await readdir(directory.path), ['job.lock']);
  });

  test('a file that is there already keeps its content, and the call returns false', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('zukhruf-fs-');
    const path = join(directory.path, 'job.lock');
    await writeFile(path, 'pid 1');

    // Act
    const created = await createExclusive(path, 'pid 2', {
      clock: globalThis,
    });

    // Assert
    assert.equal(created, false);
    assert.equal(await readFile(path, 'utf8'), 'pid 1');
  });

  test('an absent file is created with all of its content, and the call returns true', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('zukhruf-fs-');
    const path = join(directory.path, 'job.lock');
    const content = 'pid 4242\n'.repeat(1_000);

    // Act
    const created = await createExclusive(path, content, {
      clock: globalThis,
    });

    // Assert
    assert.equal(created, true);
    assert.equal(await readFile(path, 'utf8'), content);
  });

  test('of many callers that create one absent file at the same time, exactly one creates it', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('zukhruf-fs-');
    const path = join(directory.path, 'job.lock');
    const callers = Array.from({ length: 8 }, (_, index) => `pid ${index}`);

    // Act
    const results = await Promise.all(
      callers.map((caller) =>
        createExclusive(path, caller, { clock: globalThis }),
      ),
    );

    // Assert
    const winners = callers.filter((_, index) => results[index]);
    assert.equal(
      winners.length,
      1,
      `One caller must create the file, got ${winners.join(', ')}`,
    );
    assert.equal(await readFile(path, 'utf8'), winners[0]);
    assert.deepEqual(await readdir(directory.path), ['job.lock']);
  });

  test('the file appears by a link of a draft that already holds all of the content, so a reader never sees it empty', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('zukhruf-fs-');
    const path = join(directory.path, 'job.lock');
    const content = 'pid 4242\n'.repeat(1_000);
    const disk = recordLinks();

    // Act
    await disks.run(disk, () =>
      createExclusive(path, content, { clock: globalThis }),
    );

    // Assert
    assert.equal(disk.links.length, 1, 'The file must appear in one step');
    assert.equal(disk.links[0]?.to, path);
    assert.equal(
      disk.links[0].content,
      content,
      'The draft must hold all of the content before it appears at the path',
    );
  });
});
