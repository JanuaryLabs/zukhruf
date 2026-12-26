import assert from 'node:assert/strict';
import { hash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, readFile, readdir, rmdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';

import { report } from '@zukhruf/errors';
import { TemporaryFiles } from '@zukhruf/fs';

import { CorruptJournalError, Journal } from './index.ts';

interface Done {
  query: string;
  score: number;
}

function done(value: unknown): Done {
  if (
    typeof value === 'object' &&
    value !== null &&
    'query' in value &&
    typeof value.query === 'string' &&
    'score' in value &&
    typeof value.score === 'number'
  )
    return { query: value.query, score: value.score };
  throw new TypeError(`not a finished query: ${JSON.stringify(value)}`);
}

describe('read', () => {
  test('a missing file has no entries', async () => {
    // Arrange
    await using scratch = await new TemporaryFiles().directory('journal-');
    const journal = new Journal(join(scratch.path, 'run.jsonl'), done);

    // Act
    const entries = await journal.read();

    // Assert
    assert.deepEqual(entries, []);
  });

  test('gives the entries that the parse function makes, in the order of the file', async () => {
    // Arrange
    await using scratch = await new TemporaryFiles().directory('journal-', {
      files: {
        'run.jsonl': '{"query":"q2","score":2}\n{"query":"q1","score":1}\n',
      },
    });
    const journal = new Journal(join(scratch.path, 'run.jsonl'), (value) => ({
      ...done(value),
      parsed: true,
    }));

    // Act
    const entries = await journal.read();

    // Assert
    assert.deepEqual(entries, [
      { query: 'q2', score: 2, parsed: true },
      { query: 'q1', score: 1, parsed: true },
    ]);
  });

  test('drops a last line with no newline, whose write did not end, even when it is JSON', async () => {
    // Arrange
    await using scratch = await new TemporaryFiles().directory('journal-', {
      files: {
        'torn.jsonl': '{"query":"q1","score":1}\n{"query":"q2","sc',
        'unended.jsonl': '{"query":"q1","score":1}\n{"query":"q2","score":2}',
      },
    });

    // Act
    const torn = await new Journal(
      join(scratch.path, 'torn.jsonl'),
      done,
    ).read();
    const unended = await new Journal(
      join(scratch.path, 'unended.jsonl'),
      done,
    ).read();

    // Assert
    assert.deepEqual(torn, [{ query: 'q1', score: 1 }]);
    assert.deepEqual(unended, [{ query: 'q1', score: 1 }]);
  });

  test('throws CorruptJournalError with the file and the line for a complete line that is not JSON', async () => {
    // Arrange
    await using scratch = await new TemporaryFiles().directory('journal-', {
      files: {
        'run.jsonl':
          '{"query":"q1","score":1}\n{"query":\n{"query":"q3","score":3}\n',
      },
    });
    const path = join(scratch.path, 'run.jsonl');

    // Act
    const reading = new Journal(path, done).read();

    // Assert
    await assert.rejects(reading, (error: unknown) => {
      assert.ok(error instanceof CorruptJournalError);
      assert.equal(error.path, path);
      assert.equal(error.line, 2);
      assert.ok(error.cause instanceof SyntaxError);
      assert.equal(error.message, `${path}:2 is not an entry of the journal`);
      return true;
    });
  });

  test('throws CorruptJournalError with the error of the parse function for a complete line that it refuses, also the last one', async () => {
    // Arrange
    await using scratch = await new TemporaryFiles().directory('journal-', {
      files: { 'run.jsonl': '{"query":"q1","score":1}\n{"query":"q2"}\n' },
    });
    const path = join(scratch.path, 'run.jsonl');

    // Act
    const reading = new Journal(path, done).read();

    // Assert
    await assert.rejects(reading, (error: unknown) => {
      assert.ok(error instanceof CorruptJournalError);
      assert.equal(error.line, 2);
      assert.ok(error.cause instanceof TypeError);
      assert.match(error.cause.message, /not a finished query/);
      return true;
    });
  });

  test('report gives only the message of the error of a damaged line, as a person can fix it', async () => {
    // Arrange
    await using scratch = await new TemporaryFiles().directory('journal-', {
      files: { 'run.jsonl': '{"query":"q1","score":1}\n{"query":\n' },
    });
    const path = join(scratch.path, 'run.jsonl');
    const refusal: unknown = await new Journal(path, done).read().then(
      () => undefined,
      (error: unknown) => error,
    );

    // Act
    const reported = report(refusal);

    // Assert
    assert.deepEqual(reported, {
      kind: 'operational',
      message: `${path}:2 is not an entry of the journal`,
    });
  });

  test('the error of a second copy of the package is a CorruptJournalError, and report reads its mark', async () => {
    // Arrange: a module that Node loads again under another URL has a class of its own.
    const copy: unknown = await import(
      new URL('./corrupt-journal-error.ts?copy', import.meta.url).href
    );
    if (
      typeof copy !== 'object' ||
      copy === null ||
      !('CorruptJournalError' in copy) ||
      typeof copy.CorruptJournalError !== 'function'
    )
      throw new Error('the import gave no CorruptJournalError');

    // Act
    const error: unknown = Reflect.construct(copy.CorruptJournalError, [
      '/data/run.jsonl',
      2,
      { cause: new SyntaxError('no JSON') },
    ]);

    // Assert
    assert.notEqual(copy.CorruptJournalError, CorruptJournalError);
    assert.ok(error instanceof CorruptJournalError);
    assert.deepEqual(report(error), {
      kind: 'operational',
      message: '/data/run.jsonl:2 is not an entry of the journal',
    });
  });

  test('gives the entries of the calls before it, and none of an append after it', async () => {
    // Arrange
    await using scratch = await new TemporaryFiles().directory('journal-');
    const journal = new Journal(join(scratch.path, 'run.jsonl'), done);

    // Act
    const appending = [
      journal.append({ query: 'q1', score: 1 }),
      journal.append({ query: 'q2', score: 2 }),
    ];
    const reading = journal.read();
    appending.push(journal.append({ query: 'q3', score: 3 }));
    await Promise.all(appending);

    // Assert
    assert.deepEqual(await reading, [
      { query: 'q1', score: 1 },
      { query: 'q2', score: 2 },
    ]);
    assert.deepEqual(await journal.read(), [
      { query: 'q1', score: 1 },
      { query: 'q2', score: 2 },
      { query: 'q3', score: 3 },
    ]);
  });
});

describe('append', () => {
  test('writes each entry as one JSON line that a new journal on the file reads', async () => {
    // Arrange
    await using scratch = await new TemporaryFiles().directory('journal-');
    const path = join(scratch.path, 'run.jsonl');
    const journal = new Journal(path, done);

    // Act
    await journal.append({ query: 'q1', score: 1 });
    await journal.append({ query: 'q2', score: 0.5 });

    // Assert
    assert.equal(
      await readFile(path, 'utf8'),
      '{"query":"q1","score":1}\n{"query":"q2","score":0.5}\n',
    );
    assert.deepEqual(await new Journal(path, done).read(), [
      { query: 'q1', score: 1 },
      { query: 'q2', score: 0.5 },
    ]);
  });

  test('adds to the entries of an earlier run', async () => {
    // Arrange
    await using scratch = await new TemporaryFiles().directory('journal-', {
      files: { 'run.jsonl': '{"query":"q1","score":1}\n' },
    });
    const path = join(scratch.path, 'run.jsonl');

    // Act
    await new Journal(path, done).append({ query: 'q2', score: 2 });

    // Assert
    assert.equal(
      await readFile(path, 'utf8'),
      '{"query":"q1","score":1}\n{"query":"q2","score":2}\n',
    );
  });

  test('cuts off a torn last line of a crashed run, so the new line starts a line of its own', async () => {
    // Arrange
    await using scratch = await new TemporaryFiles().directory('journal-', {
      files: { 'run.jsonl': '{"query":"q1","score":1}\n{"query":"q2","sc' },
    });
    const path = join(scratch.path, 'run.jsonl');
    const journal = new Journal(path, done);

    // Act
    await journal.append({ query: 'q3', score: 3 });

    // Assert
    assert.equal(
      await readFile(path, 'utf8'),
      '{"query":"q1","score":1}\n{"query":"q3","score":3}\n',
    );
  });

  test('cuts off a torn line that is longer than one read of the tail', async () => {
    // Arrange
    const torn = `{"query":"q2","text":"${'x'.repeat(200_000)}`;
    await using scratch = await new TemporaryFiles().directory('journal-', {
      files: { 'run.jsonl': `{"query":"q1","score":1}\n${torn}` },
    });
    const path = join(scratch.path, 'run.jsonl');

    // Act
    await new Journal(path, done).append({ query: 'q3', score: 3 });

    // Assert
    assert.equal(
      await readFile(path, 'utf8'),
      '{"query":"q1","score":1}\n{"query":"q3","score":3}\n',
    );
  });

  test('cuts off a torn first line, a file with no newline at all', async () => {
    // Arrange
    await using scratch = await new TemporaryFiles().directory('journal-', {
      files: { 'run.jsonl': '{"query":"q1"' },
    });
    const path = join(scratch.path, 'run.jsonl');

    // Act
    await new Journal(path, done).append({ query: 'q2', score: 2 });

    // Assert
    assert.equal(await readFile(path, 'utf8'), '{"query":"q2","score":2}\n');
  });

  test('cuts off a line that a run crashed in after the journal was made', async () => {
    // Arrange
    await using scratch = await new TemporaryFiles().directory('journal-');
    const path = join(scratch.path, 'run.jsonl');
    const crashed = new Journal(path, done);
    await crashed.append({ query: 'q1', score: 1 });
    await writeFile(path, '{"query":"q2","sc', { flag: 'a' });

    // Act
    await new Journal(path, done).append({ query: 'q3', score: 3 });

    // Assert
    assert.deepEqual(await new Journal(path, done).read(), [
      { query: 'q1', score: 1 },
      { query: 'q3', score: 3 },
    ]);
  });

  test('makes the folder of the file', async () => {
    // Arrange
    await using scratch = await new TemporaryFiles().directory('journal-');
    const path = join(
      scratch.path,
      '.journal',
      'scifact',
      'test',
      'bm25.jsonl',
    );

    // Act
    await new Journal(path, done).append({ query: 'q1', score: 1 });

    // Assert
    assert.equal(await readFile(path, 'utf8'), '{"query":"q1","score":1}\n');
  });

  test('writes the entries in the order of the calls when the caller does not wait', async () => {
    // Arrange
    await using scratch = await new TemporaryFiles().directory('journal-', {
      files: { 'run.jsonl': '{"query":"q0","sc' },
    });
    const path = join(scratch.path, 'run.jsonl');
    const journal = new Journal(path, done);
    const queries = Array.from({ length: 50 }, (_, index) => `q${index + 1}`);

    // Act
    await Promise.all(
      queries.map((query, index) => journal.append({ query, score: index })),
    );

    // Assert
    assert.deepEqual(
      (await journal.read()).map((entry) => entry.query),
      queries,
    );
  });

  // The synchronous read runs before any later write can start, so the file
  // holds only what was written when the first of the appends resolved.
  test('writes the entries of all the appends called during a write in the one write after it', async () => {
    // Arrange
    await using scratch = await new TemporaryFiles().directory('journal-');
    const path = join(scratch.path, 'run.jsonl');
    const journal = new Journal(path, done);
    const writing = journal.append({ query: 'q0', score: 0 });
    await nextTurn();

    // Act
    const [first, ...others] = [1, 2, 3, 4, 5].map((score) =>
      journal.append({ query: `q${score}`, score }),
    );
    await first;
    const text = readFileSync(path, 'utf8');
    await Promise.all([writing, ...others]);

    // Assert
    assert.equal(
      text,
      [0, 1, 2, 3, 4, 5]
        .map((score) => `{"query":"q${score}","score":${score}}\n`)
        .join(''),
    );
    assert.equal(await readFile(path, 'utf8'), text);
  });

  test('writes an entry together with an earlier one that still waits behind a read', async () => {
    // Arrange
    await using scratch = await new TemporaryFiles().directory('journal-');
    const path = join(scratch.path, 'run.jsonl');
    const journal = new Journal(path, done);
    const writing = journal.append({ query: 'q1', score: 1 });
    const reading = journal.read();
    const waiting = journal.append({ query: 'q2', score: 2 });
    await nextTurn();

    // Act
    const joining = journal.append({ query: 'q3', score: 3 });
    await waiting;
    const text = readFileSync(path, 'utf8');
    await Promise.all([writing, reading, joining]);

    // Assert
    assert.equal(
      text,
      '{"query":"q1","score":1}\n{"query":"q2","score":2}\n{"query":"q3","score":3}\n',
    );
  });

  test('cuts off a torn last line before the entries of appends that are written together', async () => {
    // Arrange
    await using scratch = await new TemporaryFiles().directory('journal-', {
      files: { 'run.jsonl': '{"query":"q1","score":1}\n{"query":"q2","sc' },
    });
    const path = join(scratch.path, 'run.jsonl');
    const journal = new Journal(path, done);

    // Act
    const [first, second] = [3, 4].map((score) =>
      journal.append({ query: `q${score}`, score }),
    );
    await first;
    const text = readFileSync(path, 'utf8');
    await second;

    // Assert
    assert.equal(
      text,
      '{"query":"q1","score":1}\n{"query":"q3","score":3}\n{"query":"q4","score":4}\n',
    );
  });

  test('rejects each append of a write that fails with the error of that write, and writes a later one', async () => {
    // Arrange
    await using scratch = await new TemporaryFiles().directory('journal-');
    const path = join(scratch.path, 'run.jsonl');
    await mkdir(path);
    const journal = new Journal(path, done);

    // Act
    const [error, ...others] = await Promise.all(
      [1, 2, 3].map((score) =>
        journal.append({ query: `q${score}`, score }).then(
          () => undefined,
          (refusal: unknown) => refusal,
        ),
      ),
    );
    await rmdir(path);
    await journal.append({ query: 'q4', score: 4 });

    // Assert
    assert.ok(Error.isError(error));
    assert.ok('code' in error);
    assert.equal(error.code, 'EISDIR');
    assert.ok(others.every((other) => other === error));
    assert.equal(await readFile(path, 'utf8'), '{"query":"q4","score":4}\n');
  });

  test('rejects only the entry that JSON cannot hold among appends that are written together', async () => {
    // Arrange
    await using scratch = await new TemporaryFiles().directory('journal-');
    const path = join(scratch.path, 'run.jsonl');
    const journal = new Journal(path, (value) => value);

    // Act
    const outcomes = await Promise.allSettled(
      [{ query: 'q1' }, { query: 'q2', score: 2n }, { query: 'q3' }].map(
        (entry) => journal.append(entry),
      ),
    );

    // Assert
    assert.deepEqual(
      outcomes.map(({ status }) => status),
      ['fulfilled', 'rejected', 'fulfilled'],
    );
    assert.equal(
      await readFile(path, 'utf8'),
      '{"query":"q1"}\n{"query":"q3"}\n',
    );
  });

  test('rejects an entry that JSON cannot hold and writes nothing for it', async () => {
    // Arrange
    await using scratch = await new TemporaryFiles().directory('journal-');
    const path = join(scratch.path, 'run.jsonl');
    const journal = new Journal(path, (value) => value);

    // Act
    const refusal = await journal.append({ query: 'q1', score: 1n }).then(
      () => undefined,
      (error: unknown) => error,
    );
    await journal.append({ query: 'q2' });

    // Assert
    assert.ok(refusal instanceof TypeError);
    assert.equal(await readFile(path, 'utf8'), '{"query":"q2"}\n');
  });

  test('rejects each entry that has no JSON text and leaves the file as it was', async () => {
    // Arrange
    const before = '{"query":"q1"}\n{"query":"q2","sc';
    await using scratch = await new TemporaryFiles().directory('journal-', {
      files: { 'run.jsonl': before },
    });
    const path = join(scratch.path, 'run.jsonl');
    const journal = new Journal(path, (value) => value);

    // Act
    const outcomes = await Promise.all(
      [undefined, () => 'q2', Symbol('q2'), { toJSON: () => undefined }].map(
        (entry) => journal.append(entry).then(() => 'written', String),
      ),
    );

    // Assert
    const refusal =
      'TypeError: The entry has no JSON text: JSON.stringify gives undefined for it';
    assert.deepEqual(outcomes, [refusal, refusal, refusal, refusal]);
    assert.deepEqual(await journal.read(), [{ query: 'q1' }]);
    assert.equal(await readFile(path, 'utf8'), before);
  });

  test('makes no file and no folder for an entry that has no JSON text', async () => {
    // Arrange
    await using scratch = await new TemporaryFiles().directory('journal-');
    const path = join(scratch.path, 'folder', 'run.jsonl');
    const journal = new Journal(path, (value) => value);

    // Act
    const refused = journal.append(undefined);

    // Assert
    await assert.rejects(refused, TypeError);
    assert.deepEqual(await journal.read(), []);
    assert.deepEqual(await readdir(scratch.path), []);
  });

  test('rejects only the entries with no JSON text among appends that are written together', async () => {
    // Arrange
    await using scratch = await new TemporaryFiles().directory('journal-');
    const path = join(scratch.path, 'run.jsonl');
    const journal = new Journal(path, (value) => value);
    const writing = journal.append(0);
    await nextTurn();

    // Act
    const outcomes = await Promise.allSettled(
      [
        1,
        undefined,
        2,
        () => 'q',
        3,
        Symbol('q'),
        4,
        { toJSON: () => undefined },
        5,
      ].map((entry) => journal.append(entry)),
    );
    await writing;

    // Assert
    assert.deepEqual(
      outcomes.map(({ status }) => status),
      [
        'fulfilled',
        'rejected',
        'fulfilled',
        'rejected',
        'fulfilled',
        'rejected',
        'fulfilled',
        'rejected',
        'fulfilled',
      ],
    );
    assert.equal(await readFile(path, 'utf8'), '0\n1\n2\n3\n4\n5\n');
    assert.deepEqual(await journal.read(), [0, 1, 2, 3, 4, 5]);
  });

  // With no null replacer in `append`, Node 26.15 ends this whole test process here: https://github.com/nodejs/node/issues/66489
  test('writes a flat text of 270 MB, and read gives it back (the test takes about 2.2 GB of memory)', async () => {
    // Arrange: text from a Buffer is flat.
    await using scratch = await new TemporaryFiles().directory('journal-');
    const journal = new Journal(join(scratch.path, 'run.jsonl'), String);
    const text = Buffer.alloc(270_000_000, 'x').toString('latin1');

    // Act
    await journal.append(text);
    const entries = await journal.read();

    // Assert: by hash, because the message of a failed `equal` would hold both texts.
    assert.deepEqual(
      entries.map((entry) => hash('sha256', entry)),
      [hash('sha256', text)],
    );
  });

  // With no null replacer in `append`, Node 26.15 ends this whole test process here: https://github.com/nodejs/node/issues/66489
  test('rejects a flat text of 540 MB as JSON with a RangeError and writes nothing for it, and the next append is written (the test takes about 1.1 GB of memory)', async () => {
    // Arrange
    await using scratch = await new TemporaryFiles().directory('journal-');
    const path = join(scratch.path, 'run.jsonl');
    const journal = new Journal(path, (value) => value);
    await journal.append({ query: 'q1' });

    // Act: text from a Buffer is flat, and nothing holds it once the append ended.
    const refused = journal.append(
      Buffer.alloc(270_000_000, '"').toString('latin1'),
    );

    // Assert
    await assert.rejects(refused, {
      name: 'RangeError',
      message: 'Invalid string length',
    });
    assert.equal(await readFile(path, 'utf8'), '{"query":"q1"}\n');
    await journal.append({ query: 'q2' });
    assert.deepEqual(await journal.read(), [{ query: 'q1' }, { query: 'q2' }]);
  });
});

describe('remove', () => {
  test('deletes the file, so a new journal on it has no entries', async () => {
    // Arrange
    await using scratch = await new TemporaryFiles().directory('journal-');
    const path = join(scratch.path, 'run.jsonl');
    const journal = new Journal(path, done);
    await journal.append({ query: 'q1', score: 1 });

    // Act
    await journal.remove();

    // Assert
    await assert.rejects(readFile(path), { code: 'ENOENT' });
    assert.deepEqual(await new Journal(path, done).read(), []);
  });

  test('is no error when the file is missing', async () => {
    // Arrange
    await using scratch = await new TemporaryFiles().directory('journal-');
    const path = join(scratch.path, 'run.jsonl');
    const journal = new Journal(path, done);

    // Act
    await journal.remove();

    // Assert
    await assert.rejects(readFile(path), { code: 'ENOENT' });
  });

  test('runs after the appends that were called before it', async () => {
    // Arrange
    await using scratch = await new TemporaryFiles().directory('journal-');
    const path = join(scratch.path, 'run.jsonl');
    const journal = new Journal(path, done);

    // Act
    const appending = journal.append({ query: 'q1', score: 1 });
    await journal.remove();
    await appending;

    // Assert
    await assert.rejects(readFile(path), { code: 'ENOENT' });
  });

  test('keeps the entry of an append that was called after it', async () => {
    // Arrange
    await using scratch = await new TemporaryFiles().directory('journal-');
    const path = join(scratch.path, 'run.jsonl');
    const journal = new Journal(path, done);

    // Act
    const appending = [journal.append({ query: 'q1', score: 1 })];
    const removing = journal.remove();
    appending.push(journal.append({ query: 'q2', score: 2 }));
    await Promise.all([...appending, removing]);

    // Assert
    assert.equal(await readFile(path, 'utf8'), '{"query":"q2","score":2}\n');
  });
});
