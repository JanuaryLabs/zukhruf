import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';

import { TemporaryFiles } from '@zukhruf/fs';
import * as sqliteOpen from '@zukhruf/sqlite-open';

import { MissingColumnsError, Snapshot, UnavailableError } from './index.ts';

test('a read stays on one moment while the owner commits, and the next snapshot sees the commit', async () => {
  await using dir = await new TemporaryFiles().directory('snapshot-');
  const path = join(dir.path, 'source.sqlite');
  using owner = sqliteOpen.open(path);
  owner.exec(`
    CREATE TABLE notes (id INTEGER PRIMARY KEY, title TEXT);
    INSERT INTO notes (title) VALUES ('first');
  `);

  {
    using snapshot = new Snapshot(path);
    owner.exec("INSERT INTO notes (title) VALUES ('second')");

    assert.deepEqual(
      snapshot.all('SELECT title FROM notes ORDER BY id').map((row) => ({
        ...row,
      })),
      [{ title: 'first' }],
    );
  }
  using next = new Snapshot(path);
  assert.equal(next.all('SELECT count(*) AS n FROM notes')[0]?.n, 2);
});

test('a snapshot has the busy timeout that its caller gives, and that of a reader of @zukhruf/sqlite-open when the caller gives none', async () => {
  await using dir = await new TemporaryFiles().directory('snapshot-');
  const path = join(dir.path, 'source.sqlite');
  sqliteOpen.open(path).close();
  using reader = sqliteOpen.open(path, { readOnly: true });

  using given = new Snapshot(path, { timeout: 300 });
  using byDefault = new Snapshot(path);

  assert.equal(given.all('PRAGMA busy_timeout')[0]?.timeout, 300);
  assert.equal(
    byDefault.all('PRAGMA busy_timeout')[0]?.timeout,
    reader.prepare('PRAGMA busy_timeout').get()?.timeout,
  );
});

test('a write through a snapshot is refused as SQLITE_READONLY, and the file of the owner keeps its rows', async () => {
  await using dir = await new TemporaryFiles().directory('snapshot-');
  const path = join(dir.path, 'source.sqlite');
  using owner = sqliteOpen.open(path);
  owner.exec(`
    CREATE TABLE notes (id INTEGER PRIMARY KEY, title TEXT);
    INSERT INTO notes (title) VALUES ('first');
  `);

  {
    using snapshot = new Snapshot(path);
    assert.throws(
      () => snapshot.all("INSERT INTO notes (title) VALUES ('second')"),
      { errcode: 8 },
    );
  }
  assert.deepEqual(
    owner
      .prepare('SELECT title FROM notes')
      .all()
      .map((row) => ({ ...row })),
    [{ title: 'first' }],
  );
});

test('a statement that asks for bigints reads an integer beyond 2^53 exactly, at the moment of the snapshot', async () => {
  await using dir = await new TemporaryFiles().directory('snapshot-');
  const path = join(dir.path, 'source.sqlite');
  using owner = sqliteOpen.open(path);
  owner.exec(`
    CREATE TABLE visits (id INTEGER PRIMARY KEY, task INTEGER);
    INSERT INTO visits (task) VALUES (9223372036854775807);
  `);

  using snapshot = new Snapshot(path);
  owner.exec('INSERT INTO visits (task) VALUES (13399287446400972)');
  const read = snapshot.prepare('SELECT id, task FROM visits ORDER BY id', {
    readBigInts: true,
  });

  assert.deepEqual(
    read.all().map((row) => ({ ...row })),
    [{ id: 1n, task: 9223372036854775807n }],
  );
  assert.throws(
    () => snapshot.all('SELECT task FROM visits'),
    /too large to be represented as a JavaScript number/,
  );
});

test('a layout without the required columns fails with MissingColumnsError, naming each one, and closes', async () => {
  await using dir = await new TemporaryFiles().directory('snapshot-');
  const path = join(dir.path, 'source.sqlite');
  using owner = sqliteOpen.open(path);
  owner.exec('CREATE TABLE notes (id INTEGER PRIMARY KEY)');
  using snapshot = new Snapshot(path);

  assert.throws(
    () => snapshot.requireColumns({ notes: ['id', 'title'], folders: ['id'] }),
    (error: unknown) => {
      assert.ok(error instanceof MissingColumnsError);
      assert.equal(error.path, path);
      assert.deepEqual(error.missing, ['notes.title', 'folders.id']);
      return true;
    },
  );
  assert.throws(() => snapshot.all('SELECT 1'), /not open/);
});

test('a missing file is the UnavailableError of @zukhruf/sqlite-open, and a file that is no database is not', async () => {
  await using dir = await new TemporaryFiles().directory('snapshot-');
  const missing = join(dir.path, 'missing', 'source.sqlite');
  const notDatabase = join(dir.path, 'notes.txt');
  await writeFile(notDatabase, 'not a database, but long enough to be read');

  assert.throws(
    () => new Snapshot(missing),
    (error: unknown) => {
      assert.equal(UnavailableError, sqliteOpen.UnavailableError);
      assert.ok(error instanceof sqliteOpen.UnavailableError);
      assert.equal(error.path, missing);
      assert.ok(Error.isError(error.cause));
      assert.ok('errcode' in error.cause);
      assert.equal(error.cause.errcode, 14);
      return true;
    },
  );
  assert.throws(
    () => new Snapshot(notDatabase),
    (error: unknown) => {
      assert.ok(!(error instanceof UnavailableError));
      assert.match(String(error), /not a database/);
      return true;
    },
  );
});

test('a read that hits a corrupt page reaches the caller as it is, and the snapshot still closes', async () => {
  await using dir = await new TemporaryFiles().directory('snapshot-');
  const path = join(dir.path, 'source.sqlite');
  const owner = sqliteOpen.open(path, {
    journal: new sqliteOpen.RollbackJournal(),
  });
  owner.exec(`
    CREATE TABLE notes (id INTEGER PRIMARY KEY, title TEXT);
    INSERT INTO notes (title) VALUES ('first'), ('second');
  `);
  const size = Number(owner.prepare('PRAGMA page_size').get()?.page_size);
  const root = Number(
    owner
      .prepare("SELECT rootpage FROM sqlite_schema WHERE name = 'notes'")
      .get()?.rootpage,
  );
  owner.close();
  // Fills the b-tree page of notes with 0xff, so a scan of it is SQLITE_CORRUPT.
  const bytes = await readFile(path);
  bytes.fill(0xff, (root - 1) * size, root * size);
  await writeFile(path, bytes);
  const snapshot = new Snapshot(path);
  const readAndClose = () => {
    using read = snapshot;
    read.all('SELECT title FROM notes');
  };

  assert.throws(readAndClose, (error: unknown) => {
    assert.ok(Error.isError(error));
    assert.ok('errcode' in error);
    assert.equal(error.errcode, 11);
    return true;
  });
  assert.throws(() => snapshot.all('SELECT 1'), /not open/);
});
