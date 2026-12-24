import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, test } from 'node:test';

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
});
