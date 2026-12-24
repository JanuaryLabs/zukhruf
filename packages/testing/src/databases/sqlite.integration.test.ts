import assert from 'node:assert/strict';
import { access } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

import { TemporaryFiles } from '@zukhruf/fs';
import { Command, ExitError } from '@zukhruf/process';
import { UnchangedJournal, open } from '@zukhruf/sqlite-open';

import { waitFor } from '../async/wait-for.ts';
import { Sqlite } from './sqlite.ts';

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (Error.isError(error) && 'code' in error && error.code === 'ESRCH') {
      return false;
    }
    throw error;
  }
}

test('concurrent SQLite acquisitions isolate data and dispose independently', async () => {
  const sqlite = new Sqlite();
  await using resources = new AsyncDisposableStack();
  const [first, second] = await Promise.all([
    sqlite.database().then((database) => resources.use(database)),
    sqlite.database().then((database) => resources.use(database)),
  ]);
  assert.notEqual(first.path, second.path);
  for (const [database, value] of [
    [first, 1],
    [second, 2],
  ] as const) {
    database.connection.exec('CREATE TABLE isolated (value INTEGER)');
    database.connection.prepare('INSERT INTO isolated VALUES (?)').run(value);
  }

  // A second connection sees the same data: this is a real file-backed database.
  {
    using reopened = open(first.path, { readOnly: true });
    assert.equal(
      reopened.prepare('SELECT value FROM isolated').get()?.value,
      1,
    );
  }
  const { cleanup } = first;
  await cleanup();
  await cleanup();
  assert.equal(first.connection.isOpen, false);
  await assert.rejects(access(dirname(first.path)), { code: 'ENOENT' });
  assert.equal(second.connection.isOpen, true);
  assert.equal(
    second.connection.prepare('SELECT value FROM isolated').get()?.value,
    2,
  );

  await using next = await sqlite.database();
  assert.notEqual(next.path, first.path);
  assert.notEqual(next.path, second.path);
  assert.equal(
    next.connection
      .prepare(
        "SELECT COUNT(*) AS count FROM sqlite_schema WHERE type = 'table'",
      )
      .get()?.count,
    0,
  );
});

test('SQLite scope failure closes the connection and removes database and WAL files', async () => {
  const database = await new Sqlite().database();
  const failure = new Error('intentional test failure');
  const failingScope = async () => {
    await using scoped = database;
    scoped.connection.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE records (value INTEGER);
      INSERT INTO records VALUES (1);
    `);
    await access(scoped.path);
    await access(`${scoped.path}-wal`);
    throw failure;
  };
  await assert.rejects(failingScope, failure);

  assert.equal(database.connection.isOpen, false);
  await assert.rejects(access(dirname(database.path)), { code: 'ENOENT' });
  await database.cleanup();
});

test('SQLite write locks release on exceptional scope exit', async () => {
  const sqlite = new Sqlite();
  await using database = await sqlite.database();
  database.connection.exec('CREATE TABLE records (value INTEGER)');
  const failure = new Error('intentional lock scope failure');

  const failingScope = async () => {
    await using _lock = await sqlite.writeLock(database.path, 10_000);
    assert.throws(
      () => database.connection.exec('INSERT INTO records VALUES (1)'),
      /database is locked/,
    );
    throw failure;
  };
  await assert.rejects(failingScope, failure);

  database.connection.exec('INSERT INTO records VALUES (2)');
  assert.equal(
    database.connection.prepare('SELECT value FROM records').get()?.value,
    2,
  );
});

test('a SQLite database connection has the journal and the busy timeout of a new node:sqlite connection', async () => {
  // Arrange
  await using database = await new Sqlite().database();

  // Act
  const journal = database.connection.prepare('PRAGMA journal_mode').get();
  const busy = database.connection.prepare('PRAGMA busy_timeout').get();

  // Assert: a test sets its own journal, and a held write lock fails a write
  // at once instead of after a wait.
  assert.equal(journal?.journal_mode, 'delete');
  assert.equal(busy?.timeout, 0);
});

test('SQLite write locks expire while the caller waits in a synchronous write', async () => {
  const sqlite = new Sqlite();
  await using database = await sqlite.database();
  database.connection.exec('CREATE TABLE records (value INTEGER)');
  database.connection.exec('PRAGMA busy_timeout = 30000');
  using probe = open(database.path, {
    journal: new UnchangedJournal(),
    timeout: 0,
  });
  const SQLITE_BUSY = 5;
  const lockHeld = () => {
    try {
      probe.exec('BEGIN IMMEDIATE');
    } catch (error) {
      if (
        Error.isError(error) &&
        'errcode' in error &&
        error.errcode === SQLITE_BUSY
      )
        return true;
      throw error;
    }
    probe.exec('ROLLBACK');
    return false;
  };
  await using _lock = await sqlite.writeLock(database.path, 2_000);

  // Act: an order, not a duration (#7065). The probe and the write are one
  // synchronous step, so the write starts right after the probe found the
  // lock held, and it succeeds only once the holder ends the lock by itself.
  // The 2 s hold only has to outlast the resume from writeLock to the probe.
  // That a write is refused while the lock is held is the other write lock
  // tests' claim.
  const heldBeforeWrite = lockHeld();
  database.connection.exec('INSERT INTO records VALUES (2)');

  // Assert
  assert.equal(heldBeforeWrite, true);
  assert.equal(
    database.connection.prepare('SELECT value FROM records').get()?.value,
    2,
  );
});

test('SQLite write locks surface startup failure without waiting for readiness', async () => {
  const sqlite = new Sqlite();
  await using database = await sqlite.database();
  const missing = join(dirname(database.path), 'missing', 'database.sqlite');

  await assert.rejects(
    sqlite.writeLock(missing, 10_000),
    (error: unknown) =>
      Error.isError(error) &&
      'stderr' in error &&
      /unable to open database file/.test(String(error.stderr)),
  );

  database.connection.exec('CREATE TABLE records (value INTEGER)');
  await using _lock = await sqlite.writeLock(database.path, 10_000);
  assert.throws(
    () => database.connection.exec('INSERT INTO records VALUES (1)'),
    /database is locked/,
  );
});

test('a SQLite write lock ends with its holder when the process that took it dies', async (t) => {
  // Arrange: a parent process takes a lock for 10 minutes, then is killed.
  await using folder = await new TemporaryFiles().directory(
    'zukhruf-testing-write-lock-parent-',
  );
  const path = join(folder.path, 'locked.db');
  open(path, { journal: new UnchangedJournal() }).close();
  const sqlite = new URL('./sqlite.ts', import.meta.url).href;
  await using parent = await new Command(
    process.execPath,
    [
      '--input-type=module',
      '--eval',
      `
        import { Sqlite } from ${JSON.stringify(sqlite)};
        await new Sqlite().writeLock(process.argv[1], 600_000);
        process.stdout.write('locked\\n');
        setInterval(() => {}, 1_000_000);
      `,
      path,
    ],
    { name: 'lock taker', env: process.env, clock: globalThis },
  ).start({ stdin: 'ignore', stderr: 'inherit', signal: t.signal });
  let holder: number | undefined;
  try {
    const first = await parent.lines()[Symbol.asyncIterator]().next();
    assert.equal(first.value, 'locked');
    const children = await new Command('pgrep', ['-P', String(parent.pid)], {
      env: process.env,
      clock: globalThis,
    }).run();
    if (children.exitCode !== 0) throw new ExitError('pgrep', children);
    holder = Number(children.stdout);
    assert.ok(isAlive(holder));

    // Act
    parent.signal('SIGKILL');
    await parent.ended;

    // Assert: the holder exits, so the database takes a write again.
    const exited = holder;
    await waitFor(() => assert.equal(isAlive(exited), false), {
      signal: t.signal,
    });
    using database = open(path, {
      journal: new UnchangedJournal(),
      timeout: 0,
    });
    database.exec('BEGIN IMMEDIATE');
    database.exec('ROLLBACK');
  } finally {
    if (holder !== undefined && isAlive(holder))
      process.kill(holder, 'SIGKILL');
  }
});
