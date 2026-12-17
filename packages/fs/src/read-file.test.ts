import assert from 'node:assert/strict';
import type { FileHandle } from 'node:fs/promises';
import { test } from 'node:test';

import {
  DirFileSystem,
  FileNotFoundError,
  type FileSystem,
  TemporaryFiles,
  readFile,
} from './index.ts';

test('readFile gives the bytes of the whole file at the name, also bytes that are no UTF-8', async () => {
  // Arrange
  const bytes = Uint8Array.of(0xff, 0x00, 0xfe, 0x0a);
  await using folder = await new TemporaryFiles().directory('fs-read-file-', {
    files: { 'corpus/part.bin': bytes },
  });
  const fileSystem = new DirFileSystem(folder.path);

  // Act
  const read = await readFile(fileSystem, 'corpus/part.bin');

  // Assert
  assert.ok(Buffer.isBuffer(read));
  assert.deepEqual(new Uint8Array(read), bytes);
});

test('readFile with an encoding gives the text of the whole file, decoded with it', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('fs-read-file-', {
    files: { 'README.md': '# café\n' },
  });
  const fileSystem = new DirFileSystem(folder.path);

  // Act
  const read = await readFile(fileSystem, 'README.md', 'utf8');

  // Assert
  assert.equal(read, '# café\n');
});

test('readFile closes the handle that open gave once it has read the file', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('fs-read-file-', {
    files: { 'README.md': 'x' },
  });
  const disk = new DirFileSystem(folder.path);
  const opened: FileHandle[] = [];
  const fileSystem: FileSystem = {
    open: async (name) => {
      const file = await disk.open(name);
      opened.push(file);
      return file;
    },
    readDir: (name) => disk.readDir(name),
    snapshot: () => disk.snapshot(),
  };

  // Act
  await readFile(fileSystem, 'README.md');

  // Assert
  assert.deepEqual(
    opened.map((file) => file.fd),
    [-1],
  );
});

test('readFile of a name with no file rejects with the FileNotFoundError of open', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('fs-read-file-', {
    files: { 'qrels/test.tsv': 'q1\td1\t1\n' },
  });
  const fileSystem = new DirFileSystem(folder.path);

  // Act
  const read = readFile(fileSystem, 'qrels/dev.tsv', 'utf8');

  // Assert
  await assert.rejects(read, (error: unknown) => {
    assert.ok(error instanceof FileNotFoundError);
    assert.equal(error.path, 'qrels/dev.tsv');
    assert.equal(error.root, folder.path);
    return true;
  });
});
