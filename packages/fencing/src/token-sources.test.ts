import assert from 'node:assert/strict';
import { hash } from 'node:crypto';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe } from 'node:test';

import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';

import { FileTokenSource } from './file/index.ts';
import {
  CounterTokenSource,
  EpochTokenSource,
  type FencingToken,
  MonotonicClockTokenSource,
  type TokenSource,
} from './index.ts';

const sources: Array<{
  name: string;
  create(directory: string): TokenSource;
  tokens: number;
}> = [
  {
    name: 'CounterTokenSource',
    create: () => new CounterTokenSource(),
    tokens: 1000,
  },
  {
    name: 'FileTokenSource',
    create: (directory) =>
      new FileTokenSource(directory, { clock: globalThis }),
    // Each token waits for the disk, up to 60 ms on a busy Windows runner; 101 cross the counter's 10 and 100.
    tokens: 101,
  },
  {
    name: 'MonotonicClockTokenSource',
    create: () => new MonotonicClockTokenSource({ clock: process }),
    tokens: 1000,
  },
  {
    name: 'EpochTokenSource',
    create: () => new EpochTokenSource(7n),
    tokens: 1000,
  },
];

describe('Token sources', () => {
  void test.each(sources, (source) =>
    test(`${source.name} mints strictly newer tokens for a key`, async () => {
      // Arrange
      await using directory = await new TemporaryFiles().directory(
        'zukhruf-fencing-',
      );
      const tokens = source.create(directory.path);
      const minted: FencingToken[] = [];

      // Act
      for (let i = 0; i < source.tokens; i++)
        minted.push(await tokens.next('product:42'));

      // Assert
      assert.ok(
        minted.every((token, index) => {
          const before = minted[index - 1];
          return before === undefined || token.isNewerThan(before);
        }),
        'Every token must be newer than the one minted before it',
      );
    }),
  );

  test('a FileTokenSource over the same directory continues above the previous maximum', async () => {
    // Arrange: a previous process minted tokens, then exited.
    await using directory = await new TemporaryFiles().directory(
      'zukhruf-fencing-',
    );
    const previous = new FileTokenSource(directory.path, { clock: globalThis });
    await previous.next('product:42');
    const last = await previous.next('product:42');

    // Act: a new process starts over the same directory.
    const next = await new FileTokenSource(directory.path, {
      clock: globalThis,
    }).next('product:42');

    // Assert
    assert.ok(
      next.isNewerThan(last),
      `The restarted source minted ${next.toString()}, which must be newer than ${last.toString()}`,
    );
  });

  test('every token from a newer epoch beats every token from an older epoch', async () => {
    // Arrange: the old leader has minted many tokens.
    const oldLeader = new EpochTokenSource(3n);
    let oldest = await oldLeader.next('product:42');
    for (let i = 0; i < 10_000; i++)
      oldest = await oldLeader.next('product:42');

    // Act: the next leader mints its first token.
    const first = await new EpochTokenSource(4n).next('product:42');

    // Assert
    assert.ok(
      first.isNewerThan(oldest),
      `The new epoch's first token (${first.toString()}) must beat the old epoch's latest (${oldest.toString()})`,
    );
  });

  test('an epoch beyond the signed 64-bit token range is rejected', () => {
    assert.throws(() => new EpochTokenSource(1n << 31n), RangeError);
    assert.throws(() => new EpochTokenSource(-1n), RangeError);
  });

  test('a counter file that is not a number fails the mint and stays as it was, so tokens never start again at 1', async () => {
    // Arrange: the counter file of the key holds text that is not a number.
    await using directory = await new TemporaryFiles().directory(
      'zukhruf-fencing-',
    );
    const path = join(directory.path, 'product%3A42.fence');
    await writeFile(path, 'abc');

    // Act
    const minting = new FileTokenSource(directory.path, {
      clock: globalThis,
    }).next('product:42');

    // Assert
    await assert.rejects(minting, SyntaxError);
    assert.equal(await readFile(path, 'utf8'), 'abc');
  });

  // The empty file is what an unsynced write of @zukhruf/mutex 0.2.0 can leave
  // after a power loss. BigInt reads both texts as a number. No operation of
  // this version writes either one.
  void test.each(
    [
      { kind: 'an empty', text: '' },
      { kind: 'a padded', text: '   41 ' },
    ],
    ({ kind, text }) =>
      test(`${kind} counter file fails the mint with a SyntaxError that names the file, and stays as it was, so tokens never start again`, async () => {
        // Arrange
        await using directory = await new TemporaryFiles().directory(
          'zukhruf-fencing-',
        );
        const path = join(directory.path, 'product%3A42.fence');
        await writeFile(path, text);

        // Act
        const minting = new FileTokenSource(directory.path, {
          clock: globalThis,
        }).next('product:42');

        // Assert
        await assert.rejects(
          minting,
          (error) =>
            error instanceof SyntaxError && error.message.includes(path),
          'The mint must fail with a SyntaxError that names the counter file',
        );
        assert.equal(
          await readFile(path, 'utf8'),
          text,
          'The counter file must stay as it was',
        );
      }),
  );

  test('a FileTokenSource counts each key apart, in its own file', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory(
      'zukhruf-fencing-',
    );
    const tokens = new FileTokenSource(directory.path, { clock: globalThis });
    await tokens.next('product:42');
    await tokens.next('product:42');

    // Act
    const other = await tokens.next('product:43');

    // Assert
    assert.equal(other.value, 1n);
    assert.deepEqual((await readdir(directory.path)).sort(), [
      'product%3A42.fence',
      'product%3A43.fence',
    ]);
  });

  // On a case-sensitive file system (Linux) this passes whatever the file
  // names are; macOS and Windows fold case and so show the break.
  test('a FileTokenSource counts keys that differ only in letter case apart', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory(
      'zukhruf-fencing-',
    );
    const tokens = new FileTokenSource(directory.path, { clock: globalThis });
    await tokens.next('Sync');
    await tokens.next('Sync');

    // Act
    const lower = await tokens.next('sync');
    const upper = await tokens.next('SYNC');

    // Assert
    assert.deepEqual(
      { lower: lower.value, upper: upper.value },
      { lower: 1n, upper: 1n },
      "'sync' and 'SYNC' must each start their own counter at 1",
    );
  });

  test('a FileTokenSource continues the counter file that an earlier version wrote', async () => {
    // Arrange: published @zukhruf/mutex versions keep the counter as decimal text in <encoded key>.fence.
    await using directory = await new TemporaryFiles().directory(
      'zukhruf-fencing-',
    );
    await writeFile(join(directory.path, 'product%3A42.fence'), '41');

    // Act
    const token = await new FileTokenSource(directory.path, {
      clock: globalThis,
    }).next('product:42');

    // Assert
    assert.equal(token.value, 42n);
    assert.deepEqual(await readdir(directory.path), ['product%3A42.fence']);
    assert.equal(
      await readFile(join(directory.path, 'product%3A42.fence'), 'utf8'),
      '42',
    );
  });

  test('a FileTokenSource names the file of a long key as earlier versions did', async () => {
    // Arrange: a name has room for 255 characters, less '.fence' and a draft's suffix of 41, so 208 is the longest key kept as is.
    await using directory = await new TemporaryFiles().directory(
      'zukhruf-fencing-',
    );
    const tokens = new FileTokenSource(directory.path, { clock: globalThis });
    const longest = 'a'.repeat(208);
    const tooLong = 'a'.repeat(209);
    const digest = hash('sha256', Buffer.from(tooLong, 'utf16le'));

    // Act
    await tokens.next(longest);
    await tokens.next(tooLong);

    // Assert
    assert.deepEqual((await readdir(directory.path)).sort(), [
      `${'a'.repeat(32)}%%${digest}.fence`,
      `${longest}.fence`,
    ]);
  });

  test('a new CounterTokenSource and a FileTokenSource with no counter file mint 1 first', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory(
      'zukhruf-fencing-',
    );

    // Act
    const counted = await new CounterTokenSource().next('product:42');
    const filed = await new FileTokenSource(directory.path, {
      clock: globalThis,
    }).next('product:42');

    // Assert
    assert.equal(counted.value, 1n);
    assert.equal(filed.value, 1n);
  });

  test('an EpochTokenSource puts the epoch in the high 32 bits over one sequence for all keys', async () => {
    // Arrange
    const tokens = new EpochTokenSource(5n);

    // Act
    const first = await tokens.next('product:42');
    const second = await tokens.next('product:43');

    // Assert
    assert.equal(first.value, (5n << 32n) | 1n);
    assert.equal(second.value, (5n << 32n) | 2n);
  });

  test('the lowest and the highest epoch mint tokens that fit a signed 64-bit integer', async () => {
    // Arrange
    const lowest = new EpochTokenSource(0n);
    const highest = new EpochTokenSource((1n << 31n) - 1n);

    // Act
    const first = await lowest.next('product:42');
    const last = await highest.next('product:42');

    // Assert
    assert.equal(first.value, 1n);
    assert.equal(last.value, (((1n << 31n) - 1n) << 32n) | 1n);
    assert.ok(last.value < 1n << 63n);
  });
});
