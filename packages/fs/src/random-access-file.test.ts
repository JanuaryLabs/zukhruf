import assert from 'node:assert/strict';
import { type FileHandle, open, truncate } from 'node:fs/promises';
import { join } from 'node:path';

import { report } from '@zukhruf/errors';
import { test } from '@zukhruf/parameterized-test';

import {
  RandomAccessFile,
  TemporaryFiles,
  UnexpectedEndOfFileError,
} from './index.ts';

type Read = (
  buffer: Uint8Array,
  offset: number,
  length: number,
  position: number,
) => Promise<{ bytesRead: number; buffer: Uint8Array }>;

/** The handle, whose reads go through `read`, which gets the read of the disk. */
function readingThrough(
  handle: FileHandle,
  read: (disk: Read, ...asked: Parameters<Read>) => ReturnType<Read>,
): FileHandle {
  const disk: Read = handle.read.bind(handle);
  return Object.assign(handle, {
    read: (...asked: Parameters<Read>) => read(disk, ...asked),
  });
}

void test.each(
  [
    { where: 'at the start', byteLength: 10, range: [0, 3], says: '012' },
    { where: 'in the middle', byteLength: 10, range: [3, 7], says: '3456' },
    { where: 'at the end', byteLength: 10, range: [7, 10], says: '789' },
    { where: 'with no end', byteLength: 10, range: [6], says: '6789' },
    {
      where: 'with no end, in a section that is shorter than the file,',
      byteLength: 8,
      range: [6],
      says: '67',
    },
    { where: 'that is empty', byteLength: 10, range: [4, 4], says: '' },
  ] as const,
  ({ where, byteLength, range: [start, end], says }) =>
    test(`slice of a range ${where} gives its bytes`, async () => {
      // Arrange
      await using folder = await new TemporaryFiles().directory('ranges-', {
        files: { 'digits.txt': '0123456789' },
      });
      await using handle = await open(join(folder.path, 'digits.txt'));
      const file = new RandomAccessFile(handle, {
        path: 'digits.txt',
        byteLength,
        signal: undefined,
      });

      // Act
      const bytes = await file.slice(start, end);

      // Assert
      assert.equal(Buffer.from(bytes).toString(), says);
    }),
);

void test('slice of a file that is cut after the open rejects with an UnexpectedEndOfFileError that names the file and the bytes it lacks, which report gives to a person', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('ranges-', {
    files: { 'digits.txt': '0123456789' },
  });
  const path = join(folder.path, 'digits.txt');
  await using handle = await open(path);
  const file = new RandomAccessFile(handle, {
    path: 'digits.txt',
    byteLength: 10,
    signal: undefined,
  });
  await truncate(path, 5);

  // Act
  const reading = file.slice(2, 9);

  // Assert
  await assert.rejects(reading, (error) => {
    assert.ok(error instanceof UnexpectedEndOfFileError);
    assert.equal(error.name, 'UnexpectedEndOfFileError');
    assert.equal(error.path, 'digits.txt');
    assert.deepEqual(report(error), {
      kind: 'operational',
      message:
        'digits.txt gave 3 of the 7 bytes at 2: the file ends there, so get the whole file again',
    });
    return true;
  });
});

void test.each(
  [
    {
      where: 'that the file has after the byteLength',
      range: [4, 10],
      gave: '4 of the 6 bytes at 4: the file ends there, so get the whole file again',
    },
    {
      where: 'too long for the memory',
      range: [4, Number.MAX_SAFE_INTEGER],
      gave: '4 of the 9007199254740987 bytes at 4: the file ends there, so get the whole file again',
    },
    {
      where: 'that starts after the byteLength',
      range: [9, 10],
      gave: '0 of the 1 bytes at 9: the file ends there, so get the whole file again',
    },
    {
      where: 'that starts after the byteLength and has no end',
      range: [9],
      gave: 'no bytes at 9: the range starts past the end that the reader was given, so if the file was cut, get the whole file again',
    },
    {
      where: 'that is empty and starts after the byteLength',
      range: [9, 9],
      gave: 'no bytes at 9: the range starts past the end that the reader was given, so if the file was cut, get the whole file again',
    },
  ] as const,
  ({ where, range: [start, end], gave }) =>
    test(`slice past the byteLength, for a range ${where}, rejects with an UnexpectedEndOfFileError that names the file, and reads nothing`, async () => {
      // Arrange
      await using folder = await new TemporaryFiles().directory('ranges-', {
        files: { 'digits.txt': '0123456789' },
      });
      await using handle = await open(join(folder.path, 'digits.txt'));
      let reads = 0;
      const file = new RandomAccessFile(
        readingThrough(handle, (disk, ...asked) => {
          reads += 1;
          return disk(...asked);
        }),
        { path: 'digits.txt', byteLength: 8, signal: undefined },
      );

      // Act
      const reading = file.slice(start, end);

      // Assert
      await assert.rejects(reading, (error) => {
        assert.ok(error instanceof UnexpectedEndOfFileError);
        assert.equal(error.path, 'digits.txt');
        assert.equal(error.message, `digits.txt gave ${gave}`);
        return true;
      });
      assert.equal(reads, 0);
    }),
);

void test('slice at a byte that the file has after the end of a section says that the range starts past the end that the reader was given, and not past the end of the file', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('ranges-', {
    files: { 'digits.txt': '0123456789' },
  });
  await using handle = await open(join(folder.path, 'digits.txt'));
  const options = { path: 'digits.txt', signal: undefined };
  const section = new RandomAccessFile(handle, { ...options, byteLength: 8 });
  const whole = new RandomAccessFile(handle, { ...options, byteLength: 10 });

  // Act
  const ofWhole = await whole.slice(9);
  const ofSection = section.slice(9);

  // Assert
  assert.equal(Buffer.from(ofWhole).toString(), '9');
  await assert.rejects(ofSection, {
    name: 'UnexpectedEndOfFileError',
    message:
      'digits.txt gave no bytes at 9: the range starts past the end that the reader was given, so if the file was cut, get the whole file again',
  });
});

void test.each(
  [
    { fault: 'a start below 0', range: [-1, 3] },
    { fault: 'an end before the start', range: [5, 4] },
    { fault: 'an end before a start past the byteLength', range: [11, 10] },
  ] as const,
  ({ fault, range: [start, end] }) =>
    test(`slice with ${fault} rejects with a TypeError that names the file`, async () => {
      // Arrange
      await using folder = await new TemporaryFiles().directory('ranges-', {
        files: { 'digits.txt': '0123456789' },
      });
      await using handle = await open(join(folder.path, 'digits.txt'));
      const file = new RandomAccessFile(handle, {
        path: 'digits.txt',
        byteLength: 10,
        signal: undefined,
      });

      // Act
      const reading = file.slice(start, end);

      // Assert
      await assert.rejects(reading, {
        name: 'TypeError',
        code: 'ERR_INVALID_ARG_VALUE',
        message: `The range ${start} to ${end} of digits.txt must start at 0 or more and end at its start or after it`,
      });
    }),
);

void test.each(
  [
    { range: [Number.NaN], says: 'NaN to NaN' },
    { range: [1.5], says: '1.5 to 10' },
    { range: [Number.POSITIVE_INFINITY], says: 'Infinity to Infinity' },
    { range: [Number.NaN, 3], says: 'NaN to 3' },
    { range: [Number.POSITIVE_INFINITY, 3], says: 'Infinity to 3' },
    { range: [0, Number.NaN], says: '0 to NaN' },
    { range: [0, 1.5], says: '0 to 1.5' },
    { range: [0, Number.POSITIVE_INFINITY], says: '0 to Infinity' },
  ] as const,
  ({ range: [start, end], says }) =>
    test(`slice of the range ${says} rejects with a TypeError that names the file, since a range is of whole numbers`, async () => {
      // Arrange
      await using folder = await new TemporaryFiles().directory('ranges-', {
        files: { 'digits.txt': '0123456789' },
      });
      await using handle = await open(join(folder.path, 'digits.txt'));
      const file = new RandomAccessFile(handle, {
        path: 'digits.txt',
        byteLength: 10,
        signal: undefined,
      });

      // Act
      const reading = file.slice(start, end);

      // Assert
      await assert.rejects(reading, {
        name: 'TypeError',
        code: 'ERR_INVALID_ARG_VALUE',
        message: `The range ${says} of digits.txt must start and end at a whole number`,
      });
    }),
);

void test.each([Number.NaN, -1, 1.5, Number.POSITIVE_INFINITY], (byteLength) =>
  test(`a RandomAccessFile of the byteLength ${byteLength} throws a TypeError that names the file`, async () => {
    // Arrange
    await using folder = await new TemporaryFiles().directory('ranges-', {
      files: { 'digits.txt': '0123456789' },
    });
    await using handle = await open(join(folder.path, 'digits.txt'));

    // Act
    const make = () =>
      new RandomAccessFile(handle, {
        path: 'digits.txt',
        byteLength,
        signal: undefined,
      });

    // Assert
    assert.throws(make, {
      name: 'TypeError',
      code: 'ERR_INVALID_ARG_VALUE',
      message: `The byteLength of digits.txt must be a whole number of 0 or more, not ${byteLength}`,
    });
  }),
);

void test('slice fills the range from a handle whose reads give fewer bytes than asked', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('ranges-', {
    files: { 'digits.txt': '0123456789' },
  });
  await using handle = await open(join(folder.path, 'digits.txt'));
  const file = new RandomAccessFile(
    readingThrough(handle, (disk, buffer, offset, length, position) =>
      disk(buffer, offset, Math.min(length, 3), position),
    ),
    { path: 'digits.txt', byteLength: 10, signal: undefined },
  );

  // Act
  const bytes = await file.slice(1, 9);

  // Assert
  assert.equal(Buffer.from(bytes).toString(), '12345678');
});

void test('slice rejects with the error of a read that fails, as it is', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('ranges-', {
    files: { 'digits.txt': '0123456789' },
  });
  await using handle = await open(join(folder.path, 'digits.txt'));
  const failure = Object.assign(new Error('EIO: i/o error, read'), {
    code: 'EIO',
  });
  const file = new RandomAccessFile(
    readingThrough(handle, () => Promise.reject(failure)),
    { path: 'digits.txt', byteLength: 10, signal: undefined },
  );

  // Act
  const reading = file.slice(0, 10);

  // Assert
  await assert.rejects(reading, (error) => error === failure);
});

void test('slice with a signal that is aborted rejects with its reason and reads nothing', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('ranges-', {
    files: { 'digits.txt': '0123456789' },
  });
  await using handle = await open(join(folder.path, 'digits.txt'));
  const reason = new Error('the caller stopped');
  let reads = 0;
  const file = new RandomAccessFile(
    readingThrough(handle, (disk, ...asked) => {
      reads += 1;
      return disk(...asked);
    }),
    { path: 'digits.txt', byteLength: 10, signal: AbortSignal.abort(reason) },
  );

  // Act
  const reading = file.slice(0, 10);

  // Assert
  await assert.rejects(reading, (error) => error === reason);
  assert.equal(reads, 0);
});

void test('slice of a range of no whole numbers with a signal that is aborted rejects with the TypeError, since the range is checked first', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('ranges-', {
    files: { 'digits.txt': '0123456789' },
  });
  await using handle = await open(join(folder.path, 'digits.txt'));
  const file = new RandomAccessFile(handle, {
    path: 'digits.txt',
    byteLength: 10,
    signal: AbortSignal.abort(new Error('the caller stopped')),
  });

  // Act
  const reading = file.slice(Number.NaN, 3);

  // Assert
  await assert.rejects(reading, {
    name: 'TypeError',
    code: 'ERR_INVALID_ARG_VALUE',
    message:
      'The range NaN to 3 of digits.txt must start and end at a whole number',
  });
});

void test.each(
  [
    { when: 'during the first of several reads', most: 3, last: 1 },
    { when: 'during the second of several reads', most: 3, last: 2 },
    { when: 'during the read that fills the range', most: 10, last: 1 },
  ],
  ({ when, most, last }) =>
    test(`slice with a signal that is aborted ${when} rejects with its reason and reads no more`, async () => {
      // Arrange
      await using folder = await new TemporaryFiles().directory('ranges-', {
        files: { 'digits.txt': '0123456789' },
      });
      await using handle = await open(join(folder.path, 'digits.txt'));
      const reason = new Error('the caller stopped');
      const stop = new AbortController();
      let reads = 0;
      const file = new RandomAccessFile(
        readingThrough(
          handle,
          async (disk, buffer, offset, length, position) => {
            reads += 1;
            const read = await disk(
              buffer,
              offset,
              Math.min(length, most),
              position,
            );
            if (reads === last) stop.abort(reason);
            return read;
          },
        ),
        { path: 'digits.txt', byteLength: 10, signal: stop.signal },
      );

      // Act
      const reading = file.slice(0, 10);

      // Assert
      await assert.rejects(reading, (error) => error === reason);
      assert.equal(reads, last);
    }),
);

void test('slice of 2 GiB asks for at most 1 GiB in one read, since Node refuses a read of 2 GiB', async () => {
  // Arrange: the handle says that it read all it was asked for, so nothing
  // touches the memory of the range.
  await using folder = await new TemporaryFiles().directory('ranges-', {
    files: { 'large.bin': '' },
  });
  await using handle = await open(join(folder.path, 'large.bin'));
  const asked: { length: number; position: number }[] = [];
  const file = new RandomAccessFile(
    readingThrough(handle, async (_disk, buffer, _offset, length, position) => {
      asked.push({ length, position });
      return { bytesRead: length, buffer };
    }),
    { path: 'large.bin', byteLength: 2 ** 31, signal: undefined },
  );

  // Act
  const bytes = await file.slice(0);

  // Assert
  assert.equal(bytes.byteLength, 2 ** 31);
  assert.deepEqual(asked, [
    { length: 2 ** 30, position: 0 },
    { length: 2 ** 30, position: 2 ** 30 },
  ]);
});
