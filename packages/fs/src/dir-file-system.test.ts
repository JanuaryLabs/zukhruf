import assert from 'node:assert/strict';
import {
  appendFile,
  chmod,
  mkdir,
  open,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';

import { report } from '@zukhruf/errors';
import { test } from '@zukhruf/parameterized-test';

import { DirFileSystem, FileNotFoundError, TemporaryFiles } from './index.ts';

const missing =
  (path: string, root: string, code: 'ENOENT' | 'ENOTDIR') =>
  (error: unknown) => {
    assert.ok(error instanceof FileNotFoundError);
    assert.equal(error.path, path);
    assert.equal(error.root, root);
    assert.equal(Reflect.get(Object(error.cause), 'code'), code);
    return true;
  };

const refused = (name: string) => (error: unknown) => {
  assert.ok(error instanceof TypeError);
  assert.equal(Reflect.get(error, 'code'), 'ERR_INVALID_ARG_VALUE');
  assert.ok(error.message.includes(JSON.stringify(name)), error.message);
  return true;
};

const changed = (path: string) => ({
  name: 'NotReadableError',
  path,
  message: `The file '${path}' changed while it was read`,
});

/** Makes the change again and again until the promise settles, so that some of the changes come during its work. */
async function untilSettled(
  promise: Promise<unknown>,
  change: () => Promise<unknown>,
): Promise<void> {
  const settled = new AbortController();
  void Promise.allSettled([promise]).then(() => settled.abort());
  while (!settled.signal.aborted) await change();
}

test('an empty root is refused with ERR_INVALID_ARG_VALUE, so it never reads the working directory', () => {
  // Act and assert
  assert.throws(() => new DirFileSystem(''), refused(''));
});

test('the root "." is the working directory', async () => {
  // Arrange
  const fileSystem = new DirFileSystem('.');

  // Act
  const entries = await fileSystem.readDir('.');

  // Assert
  assert.deepEqual(
    entries,
    await new DirFileSystem(process.cwd()).readDir('.'),
  );
});

test('open gives a handle that reads the bytes of a file in a folder of the root', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('fs-dir-', {
    files: { 'qrels/test.tsv': 'query-id\tcorpus-id\tscore\nq1\td1\t1\n' },
  });
  const fileSystem = new DirFileSystem(folder.path);

  // Act
  await using file = await fileSystem.open('qrels/test.tsv');

  // Assert
  assert.equal(
    await file.readFile('utf8'),
    'query-id\tcorpus-id\tscore\nq1\td1\t1\n',
  );
});

test(
  'open reads a file with a ":" in its name',
  {
    skip:
      process.platform === 'win32'
        ? 'Windows refuses a ":" in a file name'
        : false,
  },
  async () => {
    // Arrange
    await using folder = await new TemporaryFiles().directory('fs-dir-');
    await writeFile(join(folder.path, 'x:y'), 'colon\n');
    const fileSystem = new DirFileSystem(folder.path);

    // Act
    await using file = await fileSystem.open('x:y');

    // Assert
    assert.equal(await file.readFile('utf8'), 'colon\n');
  },
);

test('open of a name with no file rejects with FileNotFoundError, whose cause is ENOENT', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('fs-dir-', {
    files: { 'qrels/test.tsv': 'q1\td1\t1\n' },
  });
  const fileSystem = new DirFileSystem(folder.path);

  // Act
  const opened = fileSystem.open('qrels/dev.tsv');

  // Assert
  await assert.rejects(opened, missing('qrels/dev.tsv', folder.path, 'ENOENT'));
});

test('open of a name with a file as a folder rejects with FileNotFoundError, whose cause is ENOTDIR', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('fs-dir-', {
    files: { 'corpus.jsonl': '{}\n' },
  });
  const fileSystem = new DirFileSystem(folder.path);

  // Act
  const opened = fileSystem.open('corpus.jsonl/part');

  // Assert
  await assert.rejects(
    opened,
    missing('corpus.jsonl/part', folder.path, 'ENOTDIR'),
  );
});

test(
  'open of a file that the process may not read rejects with EACCES as it is',
  {
    skip:
      process.platform === 'win32' || process.getuid?.() === 0
        ? 'chmod does not refuse a read on Windows or for root'
        : false,
  },
  async () => {
    // Arrange
    await using folder = await new TemporaryFiles().directory('fs-dir-', {
      files: { 'secret.txt': 'no\n' },
    });
    await chmod(join(folder.path, 'secret.txt'), 0o000);
    const fileSystem = new DirFileSystem(folder.path);

    // Act
    const opened = fileSystem.open('secret.txt');

    // Assert
    await assert.rejects(opened, (error: unknown) => {
      assert.ok(!(error instanceof FileNotFoundError));
      assert.equal(Reflect.get(Object(error), 'code'), 'EACCES');
      return true;
    });
  },
);

void test.each(
  [
    ['../outside.txt'],
    ['inside/../inside.txt'],
    ['./inside.txt'],
    ['inside//inner.txt'],
    ['inside/'],
    [''],
    ['a\uD800b'],
  ] as const,
  ([name]) =>
    test(`open of the name ${JSON.stringify(name)} rejects with ERR_INVALID_ARG_VALUE, though a file is at its path`, async () => {
      // Arrange
      await using folder = await new TemporaryFiles().directory('fs-dir-', {
        files: {
          'outside.txt': 'outside\n',
          'root/inside.txt': 'inside\n',
          'root/inside/inner.txt': 'inner\n',
          // The file that Node opens for the name with a lone surrogate.
          'root/a\uFFFDb': 'replaced\n',
        },
      });
      const fileSystem = new DirFileSystem(join(folder.path, 'root'));

      // Act
      const opened = fileSystem.open(name);

      // Assert
      await assert.rejects(opened, refused(name));
    }),
);

test('open of an absolute name rejects with ERR_INVALID_ARG_VALUE, though the file is there', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('fs-dir-', {
    files: { 'outside.txt': 'outside\n', 'root/inside.txt': 'inside\n' },
  });
  const fileSystem = new DirFileSystem(join(folder.path, 'root'));
  const name = join(folder.path, 'outside.txt');

  // Act
  const opened = fileSystem.open(name);

  // Assert
  await assert.rejects(opened, refused(name));
});

test('readDir of a name with a lone surrogate rejects with ERR_INVALID_ARG_VALUE, though Node finds a folder for it', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('fs-dir-', {
    files: { 'root/a\uFFFDb/inner.txt': 'inner\n' },
  });
  const fileSystem = new DirFileSystem(join(folder.path, 'root'));

  // Act
  const listed = fileSystem.readDir('a\uD800b');

  // Assert
  await assert.rejects(listed, refused('a\uD800b'));
});

test('report of an open of a name with no file says that the root has no file, and the remedy', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('fs-dir-');
  const fileSystem = new DirFileSystem(folder.path);

  // Act
  const [opened] = await Promise.allSettled([fileSystem.open('corpus.jsonl')]);

  // Assert
  assert.equal(opened.status, 'rejected');
  assert.deepEqual(report(opened.reason), {
    kind: 'operational',
    message: `${folder.path} has no file "corpus.jsonl": put it there, or correct the name`,
  });
});

test('new DirFileSystem reads nothing: a root that is not there gives FileNotFoundError only on open', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('fs-dir-');
  const root = join(folder.path, 'not-made');

  // Act
  const fileSystem = new DirFileSystem(root);

  // Assert
  assert.equal(fileSystem.root, root);
  await assert.rejects(
    fileSystem.open('corpus.jsonl'),
    missing('corpus.jsonl', root, 'ENOENT'),
  );
});

test("snapshot gives Go's dirhash.HashDir h1 for every file under the root, in the byte order of the names", async () => {
  // Arrange: the names sort apart by UTF-8 bytes and by UTF-16 code units,
  // by case, and by "-" against "/"; an empty folder is not a file.
  await using folder = await new TemporaryFiles().directory('fs-dir-', {
    files: {
      'B.txt': 'upper\n',
      'a.txt': 'lower\n',
      'a-c.txt': 'dash\n',
      'a/b.txt': 'nested\n',
      'deep/er/x.bin': new Uint8Array([0, 255, 10]),
      empty: '',
      '！.txt': 'fullwidth\n',
      '\u{1F600}.txt': 'emoji\n',
    },
  });
  await mkdir(join(folder.path, 'hollow'));
  const fileSystem = new DirFileSystem(folder.path);

  // Act
  const snapshot = await fileSystem.snapshot();

  // Assert: dirhash.HashDir(dir, "", dirhash.Hash1) of golang.org/x/mod
  // v0.44.0 on the same files.
  assert.equal(snapshot, 'h1:xwA/8LnSM0BxzLPf3i97E/UlZdxHubfsUU8L4FoGnL8=');
});

test("snapshot gives Go's h1 for a hidden file, a file below a hidden folder and a file that is not hidden", async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('fs-dir-', {
    files: {
      '.gitattributes': '*.parquet filter=lfs\n',
      '.cache/z.txt': 'cached\n',
      'a.txt': 'lower\n',
    },
  });
  const fileSystem = new DirFileSystem(folder.path);

  // Act
  const snapshot = await fileSystem.snapshot();

  // Assert: dirhash.HashDir of golang.org/x/mod v0.43.0 on the same files.
  assert.equal(snapshot, 'h1:Qn6NAVAYxhuabhTmfyz8KtCp+LPWDo50mCoWO0veNq0=');
});

test("snapshot gives Go's h1 for a file of 3 million bytes", async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('fs-dir-', {
    files: {
      'corpus.bin': Uint8Array.from({ length: 3_000_000 }, (_, at) => at % 251),
    },
  });
  const fileSystem = new DirFileSystem(folder.path);

  // Act
  const snapshot = await fileSystem.snapshot();

  // Assert: dirhash.HashDir of golang.org/x/mod v0.44.0 on the same file.
  assert.equal(snapshot, 'h1:Boh/jr9pwFsIoV6bvqXe/e5Y1lzgh45nzjS3H/tBJYc=');
});

test("snapshot changes to Go's new h1 when a line is added to one file", async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('fs-dir-', {
    files: {
      'corpus.jsonl':
        '{"_id":"d1","title":"Locks","text":"The kernel frees a file lock when its process stops."}\n' +
        '{"_id":"d2","title":"Queues","text":"A queue keeps its jobs in SQLite."}\n',
      'queries.jsonl':
        '{"_id":"q1","text":"who frees a file lock"}\n' +
        '{"_id":"q2","text":"where does a queue keep its jobs"}\n',
      'qrels/test.tsv': 'query-id\tcorpus-id\tscore\nq1\td1\t1\n',
      'qrels/dev.tsv': 'query-id\tcorpus-id\tscore\nq2\td2\t1\n',
    },
  });
  const fileSystem = new DirFileSystem(folder.path);
  const before = await fileSystem.snapshot();

  // Act
  await appendFile(join(folder.path, 'qrels/test.tsv'), 'q1\td2\t1\n');
  const after = await fileSystem.snapshot();

  // Assert: Go's dirhash on the same files, before and after.
  assert.equal(before, 'h1:uH8hCHhwtO4T1ykrFQKoiLoHcXrraO4DUpYy99hzSB0=');
  assert.equal(after, 'h1:YQ+euer+0Qs51RULhKz5OYvesmSkc+sKjEnuLDU+mQw=');
});

test(
  "snapshot hashes a symbolic link to a file as the file's bytes under the link's name, as Go's dirhash does",
  {
    skip:
      process.platform === 'win32'
        ? 'a symbolic link needs a privilege on Windows'
        : false,
  },
  async () => {
    // Arrange
    await using folder = await new TemporaryFiles().directory('fs-dir-', {
      files: { 'target.txt': 'pointed at\n' },
    });
    await symlink('target.txt', join(folder.path, 'link.txt'));
    const fileSystem = new DirFileSystem(folder.path);

    // Act
    const snapshot = await fileSystem.snapshot();

    // Assert: Go's dirhash on the same folder.
    assert.equal(snapshot, 'h1:zLMYZWL7QDkElqrosfJEoWrg1KRcp/9oyo9OGiJcrI0=');
  },
);

test(
  'snapshot of a folder with a newline in a file name rejects with ERR_INVALID_ARG_VALUE, as Go refuses one',
  {
    skip:
      process.platform === 'win32'
        ? 'Windows refuses a newline in a file name'
        : false,
  },
  async () => {
    // Arrange
    await using folder = await new TemporaryFiles().directory('fs-dir-', {
      files: { 'two\nlines.txt': 'x', 'plain.txt': 'y' },
    });
    const fileSystem = new DirFileSystem(folder.path);

    // Act
    const snapshot = fileSystem.snapshot();

    // Assert
    await assert.rejects(snapshot, refused('two\nlines.txt'));
  },
);

void test.each(
  [
    ['not-made', 'ENOENT'],
    ['corpus.jsonl', 'ENOTDIR'],
  ] as const,
  ([name, code]) =>
    test(`snapshot of the root ${JSON.stringify(name)}, which is no folder, rejects with FileNotFoundError of "." as readDir does, whose cause is ${code}`, async () => {
      // Arrange
      await using folder = await new TemporaryFiles().directory('fs-dir-', {
        files: { 'corpus.jsonl': '{}\n' },
      });
      const root = join(folder.path, name);
      const fileSystem = new DirFileSystem(root);

      // Act
      const snapshot = () => fileSystem.snapshot();
      const listed = () => fileSystem.readDir('.');

      // Assert
      await assert.rejects(snapshot, missing('.', root, code));
      await assert.rejects(listed, missing('.', root, code));
    }),
);

void test.each([['not-made'], ['corpus.jsonl']] as const, ([name]) =>
  test(`report of a snapshot and of a readDir of the root ${JSON.stringify(name)}, which is no folder, says that there is no such folder, and the remedy`, async () => {
    // Arrange
    await using folder = await new TemporaryFiles().directory('fs-dir-', {
      files: { 'corpus.jsonl': '{}\n' },
    });
    const root = join(folder.path, name);
    const fileSystem = new DirFileSystem(root);

    // Act
    const outcomes = await Promise.allSettled([
      fileSystem.snapshot(),
      fileSystem.readDir('.'),
    ]);

    // Assert
    for (const outcome of outcomes) {
      assert.equal(outcome.status, 'rejected');
      assert.deepEqual(report(outcome.reason), {
        kind: 'operational',
        message: `There is no folder ${root}: make it, or correct the path`,
      });
    }
  }),
);

test(
  'report of a snapshot with a symbolic link to no file says that the root has no file, and the remedy',
  {
    skip:
      process.platform === 'win32'
        ? 'a symbolic link needs a privilege on Windows'
        : false,
  },
  async () => {
    // Arrange
    await using folder = await new TemporaryFiles().directory('fs-dir-');
    await symlink('nowhere', join(folder.path, 'link.txt'));
    const fileSystem = new DirFileSystem(folder.path);

    // Act
    const [snapshot] = await Promise.allSettled([fileSystem.snapshot()]);

    // Assert
    assert.equal(snapshot.status, 'rejected');
    assert.deepEqual(report(snapshot.reason), {
      kind: 'operational',
      message: `${folder.path} has no file "link.txt": put it there, or correct the name`,
    });
  },
);

void test.each(
  [
    ['nowhere', 'ENOENT'],
    ['a.txt/part', 'ENOTDIR'],
  ] as const,
  ([target, code]) =>
    test(
      `snapshot of a folder with a symbolic link to ${JSON.stringify(target)}, which is no file, rejects with FileNotFoundError of the link as open does, whose cause is ${code}`,
      {
        skip:
          process.platform === 'win32'
            ? 'a symbolic link needs a privilege on Windows'
            : false,
      },
      async () => {
        // Arrange
        await using folder = await new TemporaryFiles().directory('fs-dir-', {
          files: { 'corpus/a.txt': 'a\n' },
        });
        await symlink(target, join(folder.path, 'corpus/link.txt'));
        const fileSystem = new DirFileSystem(folder.path);

        // Act
        const snapshot = () => fileSystem.snapshot();
        const opened = () => fileSystem.open('corpus/link.txt');

        // Assert
        const missingLink = missing('corpus/link.txt', folder.path, code);
        await assert.rejects(snapshot, missingLink);
        await assert.rejects(opened, missingLink);
      },
    ),
);

test(
  'snapshot of a folder with a symbolic link to itself rejects with ELOOP as it is, as open does',
  {
    skip:
      process.platform === 'win32'
        ? 'a symbolic link needs a privilege on Windows'
        : false,
  },
  async () => {
    // Arrange
    await using folder = await new TemporaryFiles().directory('fs-dir-');
    await symlink('loop.txt', join(folder.path, 'loop.txt'));
    const fileSystem = new DirFileSystem(folder.path);

    // Act
    const snapshot = () => fileSystem.snapshot();
    const opened = () => fileSystem.open('loop.txt');

    // Assert
    const loop = (error: unknown) => {
      assert.ok(!(error instanceof FileNotFoundError));
      assert.equal(Reflect.get(Object(error), 'code'), 'ELOOP');
      return true;
    };
    await assert.rejects(snapshot, loop);
    await assert.rejects(opened, loop);
  },
);

test(
  'snapshot of a folder with a file that the process may not read rejects with EACCES and the path of the file, as open does',
  {
    skip:
      process.platform === 'win32' || process.getuid?.() === 0
        ? 'chmod does not refuse a read on Windows or for root'
        : false,
  },
  async () => {
    // Arrange
    await using folder = await new TemporaryFiles().directory('fs-dir-', {
      files: { 'corpus/a.txt': 'a\n', 'corpus/secret.txt': 'no\n' },
    });
    const secret = join(folder.path, 'corpus/secret.txt');
    await chmod(secret, 0o000);
    const fileSystem = new DirFileSystem(folder.path);

    // Act
    const snapshot = () => fileSystem.snapshot();
    const opened = () => fileSystem.open('corpus/secret.txt');

    // Assert
    const denied = {
      name: 'Error',
      code: 'EACCES',
      path: secret,
      message: `EACCES: permission denied, open '${secret}'`,
    };
    await assert.rejects(snapshot, denied);
    await assert.rejects(opened, denied);
  },
);

test(
  "snapshot of a folder with a symbolic link to a folder rejects with EISDIR and the path of the link, as Go's dirhash does",
  {
    skip:
      process.platform === 'win32'
        ? 'a symbolic link needs a privilege on Windows'
        : false,
  },
  async () => {
    // Arrange
    await using folder = await new TemporaryFiles().directory('fs-dir-', {
      files: { 'corpus/a.txt': 'a\n' },
    });
    const link = join(folder.path, 'link');
    await symlink('corpus', link);
    const fileSystem = new DirFileSystem(folder.path);

    // Act
    const snapshot = fileSystem.snapshot();

    // Assert
    await assert.rejects(snapshot, {
      name: 'Error',
      code: 'EISDIR',
      path: link,
      message: `EISDIR: illegal operation on a directory, read '${link}'`,
    });
  },
);

test(
  'snapshot of a folder with two symbolic links to its parent rejects with EISDIR and the path of the first link',
  {
    skip:
      process.platform === 'win32'
        ? 'a symbolic link needs a privilege on Windows'
        : false,
  },
  async () => {
    // Arrange
    await using folder = await new TemporaryFiles().directory('fs-dir-', {
      files: { 'corpus/a.txt': 'a\n' },
    });
    const first = join(folder.path, 'corpus/first');
    await symlink('..', first);
    await symlink('..', join(folder.path, 'corpus/second'));
    const fileSystem = new DirFileSystem(folder.path);

    // Act
    const snapshot = fileSystem.snapshot();

    // Assert
    await assert.rejects(snapshot, {
      name: 'Error',
      code: 'EISDIR',
      path: first,
      message: `EISDIR: illegal operation on a directory, read '${first}'`,
    });
  },
);

test(
  'snapshot of a folder that holds an empty folder whose name is not UTF-8 rejects with FileNotFoundError and the name that Node gives it',
  {
    skip:
      process.platform === 'linux'
        ? false
        : 'only Linux keeps a name that is not UTF-8',
  },
  async () => {
    // Arrange
    await using folder = await new TemporaryFiles().directory('fs-dir-', {
      files: { 'a.txt': 'a\n' },
    });
    await mkdir(
      Buffer.concat([Buffer.from(join(folder.path, 'f')), Buffer.of(0xe9)]),
    );
    const fileSystem = new DirFileSystem(folder.path);

    // Act
    const snapshot = fileSystem.snapshot();

    // Assert
    await assert.rejects(snapshot, missing('f\uFFFD', folder.path, 'ENOENT'));
  },
);

test('snapshot rejects with NotReadableError and the path of a file that grows while the snapshot reads it', async () => {
  // Arrange: a read of 32 MiB takes much longer than one append.
  await using folder = await new TemporaryFiles().directory('fs-dir-', {
    files: { 'corpus/big.bin': new Uint8Array(32 * 1024 * 1024) },
  });
  const path = join(folder.path, 'corpus/big.bin');
  const fileSystem = new DirFileSystem(folder.path);

  // Act
  const snapshot = fileSystem.snapshot();
  await untilSettled(snapshot, () => appendFile(path, 'more\n'));

  // Assert
  await assert.rejects(snapshot, changed(path));
});

test('snapshot rejects with NotReadableError and the path of a file whose bytes are replaced in place, with the same size and a new modification time, while the snapshot reads it', async () => {
  // Arrange: a read of 32 MiB takes much longer than one write.
  await using folder = await new TemporaryFiles().directory('fs-dir-', {
    files: { 'corpus/big.bin': new Uint8Array(32 * 1024 * 1024) },
  });
  const path = join(folder.path, 'corpus/big.bin');
  const fileSystem = new DirFileSystem(folder.path);
  await using writer = await open(path, 'r+');
  let modifiedAt = 1;

  // Act
  const snapshot = fileSystem.snapshot();
  await untilSettled(snapshot, async () => {
    await writer.write('new', 0);
    modifiedAt += 1;
    await writer.utimes(modifiedAt, modifiedAt);
  });

  // Assert
  await assert.rejects(snapshot, changed(path));
});

test('readDir lists the entries of a folder by their base names, in the byte order of the names, with the folders marked', async () => {
  // Arrange: the names sort apart by UTF-8 bytes and by UTF-16 code units,
  // by case, and by "-" against ".".
  await using folder = await new TemporaryFiles().directory('fs-dir-', {
    files: {
      'corpus/B.txt': 'upper\n',
      'corpus/a.txt': 'lower\n',
      'corpus/a-c.txt': 'dash\n',
      'corpus/a/b.txt': 'nested\n',
      'corpus/！.txt': 'fullwidth\n',
      'corpus/\u{1F600}.txt': 'emoji\n',
    },
  });
  await mkdir(join(folder.path, 'corpus/hollow'));
  const fileSystem = new DirFileSystem(folder.path);

  // Act
  const entries = await fileSystem.readDir('corpus');

  // Assert
  assert.deepEqual(entries, [
    { name: 'B.txt', isDirectory: false, type: 'file' },
    { name: 'a', isDirectory: true },
    { name: 'a-c.txt', isDirectory: false, type: 'file' },
    { name: 'a.txt', isDirectory: false, type: 'file' },
    { name: 'hollow', isDirectory: true },
    { name: '！.txt', isDirectory: false, type: 'file' },
    { name: '\u{1F600}.txt', isDirectory: false, type: 'file' },
  ]);
});

test(
  'readDir marks a symbolic link to a folder or to a file as no directory, as Go reports it',
  {
    skip:
      process.platform === 'win32'
        ? 'a symbolic link needs a privilege on Windows'
        : false,
  },
  async () => {
    // Arrange
    await using folder = await new TemporaryFiles().directory('fs-dir-', {
      files: { 'corpus/shard.txt': 'x\n', 'corpus/inner/deep.txt': 'y\n' },
    });
    await symlink('inner', join(folder.path, 'corpus/to-folder'));
    await symlink('shard.txt', join(folder.path, 'corpus/to-file'));
    const fileSystem = new DirFileSystem(folder.path);

    // Act
    const entries = await fileSystem.readDir('corpus');

    // Assert
    assert.deepEqual(entries, [
      { name: 'inner', isDirectory: true },
      { name: 'shard.txt', isDirectory: false, type: 'file' },
      { name: 'to-file', isDirectory: false, type: 'symlink' },
      { name: 'to-folder', isDirectory: false, type: 'symlink' },
    ]);
  },
);

test('readDir of "." lists the root', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('fs-dir-', {
    files: { 'queries.jsonl': '{}\n', 'qrels/test.tsv': 'q1\td1\t1\n' },
  });
  const fileSystem = new DirFileSystem(folder.path);

  // Act
  const entries = await fileSystem.readDir('.');

  // Assert
  assert.deepEqual(entries, [
    { name: 'qrels', isDirectory: true },
    { name: 'queries.jsonl', isDirectory: false, type: 'file' },
  ]);
});

void test.each(
  [
    ['qrels/dev', 'ENOENT'],
    ['corpus.jsonl', 'ENOTDIR'],
  ] as const,
  ([name, code]) =>
    test(`readDir of ${JSON.stringify(name)}, which is no folder, rejects with FileNotFoundError, whose cause is ${code}`, async () => {
      // Arrange
      await using folder = await new TemporaryFiles().directory('fs-dir-', {
        files: { 'corpus.jsonl': '{}\n', 'qrels/test.tsv': 'q1\td1\t1\n' },
      });
      const fileSystem = new DirFileSystem(folder.path);

      // Act
      const listed = fileSystem.readDir(name);

      // Assert
      await assert.rejects(listed, missing(name, folder.path, code));
    }),
);

void test.each([['x.lock'], ['not-made']] as const, ([name]) =>
  test(`report of a readDir of ${JSON.stringify(name)}, which is no folder, says that the root has no folder, and the remedy`, async () => {
    // Arrange
    await using folder = await new TemporaryFiles().directory('fs-dir-', {
      files: { 'x.lock': '' },
    });
    const fileSystem = new DirFileSystem(folder.path);

    // Act
    const [listed] = await Promise.allSettled([fileSystem.readDir(name)]);

    // Assert
    assert.equal(listed.status, 'rejected');
    assert.deepEqual(report(listed.reason), {
      kind: 'operational',
      message: `${folder.path} has no folder ${JSON.stringify(name)}: put it there, or correct the name`,
    });
  }),
);

void test.each(
  [['../root'], ['./inside'], ['inside//'], ['inside/'], ['']] as const,
  ([name]) =>
    test(`readDir of the name ${JSON.stringify(name)} rejects with ERR_INVALID_ARG_VALUE, though a folder is at its path`, async () => {
      // Arrange
      await using folder = await new TemporaryFiles().directory('fs-dir-', {
        files: { 'root/inside/inner.txt': 'inner\n' },
      });
      const fileSystem = new DirFileSystem(join(folder.path, 'root'));

      // Act
      const listed = fileSystem.readDir(name);

      // Assert
      await assert.rejects(listed, refused(name));
    }),
);
