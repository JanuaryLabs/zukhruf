import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import {
  chownSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { chmod } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { test } from '@testrig/parameterized';

import {
  DeniedError,
  type Journal,
  MissingError,
  PersistentWriteAheadLog,
  RollbackJournal,
  SQLITE_BUSY,
  UnavailableError,
  UnchangedJournal,
  WriteAheadLog,
  open,
} from './index.ts';
import { scratchDirectory } from './testing/scratch-directory.ts';

// chmod denies nothing on Windows, and nothing to root.
const noChmod = process.platform === 'win32' || process.getuid?.() === 0;

const journals = [
  ['WriteAheadLog', () => new WriteAheadLog()],
  ['PersistentWriteAheadLog', () => new PersistentWriteAheadLog()],
] as const;

// Runs a script in a new node process that imports this package's source, as
// a second program that opens the same database does.
function inChild(script: string): ReturnType<typeof spawnSync> {
  const index = new URL('./index.ts', import.meta.url).href;
  return spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '--eval',
      `import { open, PersistentWriteAheadLog, WriteAheadLog } from ${JSON.stringify(index)};\n${script}`,
    ],
    { encoding: 'utf8' },
  );
}

test(
  'a reader that cannot write the folder reads a persistent write-ahead log after the owner closes',
  // chmod 0555 stands in for the Codex sandbox, which lets a reader read the
  // folder but not write it.
  { skip: noChmod },
  async () => {
    await using dir = await scratchDirectory();
    const path = join(dir.path, 'notes.sqlite');
    {
      using owner = open(path, { journal: new PersistentWriteAheadLog() });
      owner.exec(`CREATE TABLE notes (title TEXT);
        INSERT INTO notes VALUES ('first')`);
    }
    await chmod(dir.path, 0o555);
    try {
      using reader = open(path, { readOnly: true });

      assert.deepEqual(
        reader
          .prepare('SELECT title FROM notes')
          .all()
          .map((row) => row.title),
        ['first'],
      );
    } finally {
      await chmod(dir.path, 0o755);
    }
  },
);

void test.each(journals, ([name, journal]) =>
  test(`${name}: a reader does not wait for an owner that writes a large transaction`, async () => {
    await using dir = await scratchDirectory();
    const path = join(dir.path, 'notes.sqlite');
    using owner = open(path, { journal: journal() });
    owner.exec(`CREATE TABLE notes (title TEXT);
      INSERT INTO notes VALUES ('first')`);
    // A transaction larger than the page cache: in a rollback journal it
    // takes the exclusive lock before the commit, and stops every reader.
    owner.exec('PRAGMA cache_size = 1; BEGIN');
    const insert = owner.prepare('INSERT INTO notes VALUES (?)');
    for (let row = 0; row < 2000; row++) insert.run('x'.repeat(200));
    try {
      using reader = open(path, { readOnly: true, timeout: 0 });

      assert.deepEqual(
        reader
          .prepare('SELECT title FROM notes')
          .all()
          .map((row) => row.title),
        ['first'],
      );
    } finally {
      owner.exec('ROLLBACK');
    }
  }),
);
void test.each(journals, ([name]) =>
  test(`${name}: an owner killed inside a write transaction leaves a file that a reader reads at once, with only the commits`, async () => {
    await using dir = await scratchDirectory();
    const path = join(dir.path, 'notes.sqlite');
    const child = inChild(`
        const owner = open(${JSON.stringify(path)}, { journal: new ${name}() });
        owner.exec("CREATE TABLE notes (title TEXT); INSERT INTO notes VALUES ('first')");
        owner.exec('PRAGMA cache_size = 1; BEGIN');
        const insert = owner.prepare('INSERT INTO notes VALUES (?)');
        for (let row = 0; row < 2000; row++) insert.run('x'.repeat(200));
        process.kill(process.pid, 'SIGKILL');`);
    assert.equal(child.signal, 'SIGKILL', String(child.stderr));

    using reader = open(path, { readOnly: true, timeout: 0 });

    assert.deepEqual(
      reader
        .prepare('SELECT title FROM notes')
        .all()
        .map((row) => row.title),
      ['first'],
    );
  }),
);

test('a reader never changes a database in a rollback journal', async () => {
  await using dir = await scratchDirectory();
  const path = join(dir.path, 'vendor.sqlite');
  // A program that is not ours keeps its store in a rollback journal.
  {
    using vendor = new DatabaseSync(path);
    vendor.exec(`CREATE TABLE notes (title TEXT);
      INSERT INTO notes VALUES ('first')`);
  }
  const before = readFileSync(path);

  {
    using reader = open(path, { readOnly: true });
    assert.equal(
      reader.prepare('PRAGMA journal_mode').get()?.journal_mode,
      'delete',
    );
    reader.prepare('SELECT title FROM notes').all();
  }

  assert.deepEqual(readFileSync(path), before);
  assert.deepEqual(readdirSync(dir.path).toSorted(), ['vendor.sqlite']);
});

// The failures that the caller can fix are UnavailableError, with the path
// and the error of SQLite as the cause.
// CANTOPEN (14) for a missing or denied file; READONLY_DIRECTORY (1544) for
// a folder that denies the write of the journal.
function unavailable(path: string, errcode: 14 | 1544 = 14) {
  return (error: unknown) => {
    assert.ok(error instanceof UnavailableError, String(error));
    assert.equal(error.path, path);
    assert.ok(Error.isError(error.cause));
    assert.ok('errcode' in error.cause);
    assert.equal(error.cause.errcode, errcode);
    return true;
  };
}

test('a missing file, or a missing folder, is an UnavailableError', async () => {
  await using dir = await scratchDirectory();
  const file = join(dir.path, 'missing.sqlite');
  const folder = join(dir.path, 'missing', 'notes.sqlite');

  assert.throws(() => open(file, { readOnly: true }), unavailable(file));
  assert.throws(() => open(folder), unavailable(folder));
});

test(
  'a file that the system denies is an UnavailableError, for a reader and for an owner',
  // chmod 000 stands in for a privacy denial of macOS, which gives SQLite the
  // same CANTOPEN (14).
  { skip: noChmod },
  async () => {
    await using dir = await scratchDirectory();
    const path = join(dir.path, 'notes.sqlite');
    open(path).close();
    await chmod(path, 0o000);

    assert.throws(() => open(path, { readOnly: true }), unavailable(path));
    assert.throws(() => open(path), unavailable(path));
  },
);

test(
  'an owner in a folder that it cannot write is an UnavailableError',
  { skip: noChmod },
  async () => {
    await using dir = await scratchDirectory();
    const path = join(dir.path, 'notes.sqlite');
    new DatabaseSync(path).close();
    await chmod(dir.path, 0o555);
    try {
      assert.throws(() => open(path), unavailable(path, 1544));
    } finally {
      await chmod(dir.path, 0o755);
    }
  },
);

test('a file that is not a database is the error of SQLite, not an UnavailableError', async () => {
  await using dir = await scratchDirectory();
  const path = join(dir.path, 'notes.sqlite');
  writeFileSync(
    path,
    'not a database, but a text file of more than one page. '.repeat(100),
  );

  for (const attempt of [
    () => open(path),
    () =>
      open(path, { readOnly: true })
        .prepare('SELECT 1 FROM sqlite_schema')
        .get(),
  ])
    assert.throws(attempt, (error: unknown) => {
      assert.ok(!(error instanceof UnavailableError), String(error));
      assert.ok(Error.isError(error));
      assert.ok('errcode' in error);
      assert.equal(error.errcode, 26);
      return true;
    });
});

test(
  'an owner whose journal step fails leaves no file open',
  { skip: !existsSync('/dev/fd') },
  async () => {
    await using dir = await scratchDirectory();
    const path = join(dir.path, 'notes.sqlite');
    writeFileSync(
      path,
      'not a database, but a text file of more than one page. '.repeat(100),
    );
    const before = readdirSync('/dev/fd').length;

    assert.throws(
      () => open(path),
      (error: unknown) =>
        Error.isError(error) && 'errcode' in error && error.errcode === 26,
    );

    assert.equal(readdirSync('/dev/fd').length, before);
  },
);

test(
  'UnavailableError.from takes the file system codes for a missing or denied file',
  { skip: noChmod },
  async () => {
    await using dir = await scratchDirectory();
    const file = join(dir.path, 'notes.sqlite');
    writeFileSync(file, '');
    const denied = join(dir.path, 'denied.sqlite');
    writeFileSync(denied, '');
    await chmod(denied, 0o000);
    const failures = {
      ENOENT: () => statSync(join(dir.path, 'missing.sqlite')),
      ENOTDIR: () => statSync(join(file, 'child.sqlite')),
      EACCES: () => readFileSync(denied),
      // Only root can give a file to another user.
      EPERM: () => chownSync(file, 0, 0),
    };

    for (const [code, fail] of Object.entries(failures)) {
      const error = thrown(fail);
      assert.ok(Error.isError(error), code);
      assert.ok('code' in error, code);
      assert.equal(error.code, code);
      const unavailable = UnavailableError.from(file, error);
      assert.ok(unavailable instanceof UnavailableError, code);
      assert.equal(unavailable.path, file);
      assert.equal(unavailable.cause, error);
    }
    assert.equal(UnavailableError.from(file, new Error('other')), undefined);
  },
);

// The class says which of the two the caller must fix: a MissingError is a
// wrong path, a DeniedError is a grant that the process does not have.
function unavailableAs(
  kind: typeof MissingError | typeof DeniedError,
  path: string,
  errcode: 14 | 1544 = 14,
) {
  return (error: unknown) => {
    assert.ok(error instanceof kind, String(error));
    assert.equal(error.name, kind.name);
    assert.equal(error.path, path);
    assert.ok(Error.isError(error.cause));
    assert.ok('errcode' in error.cause);
    assert.equal(error.cause.errcode, errcode);
    return true;
  };
}

test('a path with no file is a MissingError', async () => {
  // Arrange
  await using dir = await scratchDirectory();
  const path = join(dir.path, 'missing.sqlite');

  // Act
  const opening = () => open(path, { readOnly: true });

  // Assert
  assert.throws(opening, unavailableAs(MissingError, path));
});

test('a file in a folder that is not there, or below a file, is a MissingError, for a reader and for an owner', async () => {
  // Arrange
  await using dir = await scratchDirectory();
  const inMissingFolder = join(dir.path, 'missing', 'notes.sqlite');
  const file = join(dir.path, 'notes.sqlite');
  writeFileSync(file, '');
  const belowFile = join(file, 'child.sqlite');

  // Act
  const attempts = [inMissingFolder, belowFile].flatMap((path) => [
    [path, () => open(path, { readOnly: true })] as const,
    [path, () => open(path)] as const,
  ]);

  // Assert
  for (const [path, opening] of attempts)
    assert.throws(opening, unavailableAs(MissingError, path));
});

test(
  'a file with mode 000 is a DeniedError, for a reader and for an owner',
  { skip: noChmod },
  async () => {
    // Arrange
    await using dir = await scratchDirectory();
    const path = join(dir.path, 'notes.sqlite');
    open(path).close();
    await chmod(path, 0o000);

    // Act
    const reading = () => open(path, { readOnly: true });
    const owning = () => open(path);

    // Assert
    assert.throws(reading, unavailableAs(DeniedError, path));
    assert.throws(owning, unavailableAs(DeniedError, path));
  },
);

test(
  'a path in a folder with mode 000 is a DeniedError, with or without a file there',
  // The system does not say whether a file is in a folder that it denies.
  { skip: noChmod },
  async () => {
    // Arrange
    await using dir = await scratchDirectory();
    const folder = join(dir.path, 'denied');
    const present = join(folder, 'notes.sqlite');
    const absent = join(folder, 'missing.sqlite');
    mkdirSync(folder);
    open(present).close();
    await chmod(folder, 0o000);
    try {
      // Act
      const attempts = [present, absent].flatMap((path) => [
        [path, () => open(path, { readOnly: true })] as const,
        [path, () => open(path)] as const,
      ]);

      // Assert
      for (const [path, opening] of attempts)
        assert.throws(opening, unavailableAs(DeniedError, path));
    } finally {
      await chmod(folder, 0o755);
    }
  },
);

test(
  'an owner in a folder that it cannot write is a DeniedError',
  { skip: noChmod },
  async () => {
    // Arrange
    await using dir = await scratchDirectory();
    const path = join(dir.path, 'notes.sqlite');
    new DatabaseSync(path).close();
    await chmod(dir.path, 0o555);
    try {
      // Act
      const owning = () => open(path);

      // Assert
      assert.throws(owning, unavailableAs(DeniedError, path, 1544));
    } finally {
      await chmod(dir.path, 0o755);
    }
  },
);

test(
  'a failure that the second look cannot decide is a plain UnavailableError',
  { skip: noChmod },
  async () => {
    // Arrange: a symbolic link to itself is not missing and not denied, and
    // the file system cannot open the text of a file: URL as a path.
    await using dir = await scratchDirectory();
    const loop = join(dir.path, 'loop.sqlite');
    symlinkSync(loop, loop);
    const denied = join(dir.path, 'notes.sqlite');
    open(denied).close();
    await chmod(denied, 0o000);
    const url = pathToFileURL(denied);

    // Act
    const attempts = [
      [loop, () => open(loop, { readOnly: true })] as const,
      [String(url), () => open(url, { readOnly: true })] as const,
    ];

    // Assert
    for (const [path, opening] of attempts)
      assert.throws(opening, (error: unknown) => {
        assert.ok(unavailable(path)(error));
        assert.ok(!(error instanceof MissingError), String(error));
        assert.ok(!(error instanceof DeniedError), String(error));
        return true;
      });
  },
);

test(
  'UnavailableError.from gives a MissingError for ENOENT and ENOTDIR, and a DeniedError for EACCES and EPERM',
  { skip: noChmod },
  async () => {
    // Arrange
    await using dir = await scratchDirectory();
    const file = join(dir.path, 'notes.sqlite');
    writeFileSync(file, '');
    const denied = join(dir.path, 'denied.sqlite');
    writeFileSync(denied, '');
    await chmod(denied, 0o000);
    const failures = [
      [
        MissingError,
        'ENOENT',
        () => statSync(join(dir.path, 'missing.sqlite')),
      ],
      [MissingError, 'ENOTDIR', () => statSync(join(file, 'child.sqlite'))],
      [DeniedError, 'EACCES', () => readFileSync(denied)],
      // Only root can give a file to another user.
      [DeniedError, 'EPERM', () => chownSync(file, 0, 0)],
    ] as const;

    for (const [kind, code, fail] of failures) {
      const error = thrown(fail);
      assert.ok(Error.isError(error), code);
      assert.ok('code' in error, code);
      assert.equal(error.code, code);

      // Act
      const unavailable = UnavailableError.from(file, error);

      // Assert
      assert.ok(unavailable instanceof kind, code);
      assert.equal(unavailable.name, kind.name, code);
      assert.equal(unavailable.path, file);
      assert.equal(unavailable.cause, error);
      assert.match(unavailable.message, /cannot be opened/);
    }
  },
);

// Each class makes a message of its own. A path that starts with "file:" is a
// plain UnavailableError. open gives a DeniedError only for a file on the disk,
// whose path has the length of the scratch folder, so that case makes the
// error, as @zukhruf/fs does.
const pathMessages = [
  {
    name: 'UnavailableError',
    prefix: 'file:',
    fail: (path: string) => open(path, { readOnly: true }),
    message: (quoted: string) =>
      `The database at ${quoted} cannot be opened: the file is missing, or this process has no access to it. Give the process access, or check the path.`,
  },
  {
    name: 'MissingError',
    prefix: '',
    fail: (path: string) => open(path, { readOnly: true }),
    message: (quoted: string) =>
      `The database at ${quoted} cannot be opened: the file, or a folder on its path, is not there. Check the path, or make the database first.`,
  },
  {
    name: 'DeniedError',
    prefix: '',
    fail: (path: string) => {
      throw new DeniedError(path, new Error('denied'));
    },
    message: (quoted: string) =>
      `The database at ${quoted} cannot be opened: the system denies this process access to the file, or to a folder on its path. Give the process access.`,
  },
];

void test.each(pathMessages, ({ name, prefix, fail, message }) =>
  test(`the message of ${name} quotes a path of more than 128 characters whole, with its file name`, () => {
    // Arrange
    const path = `${prefix.padEnd(150, 'k')}/orders.db`;

    // Act
    const failing = () => fail(path);

    // Assert
    assert.throws(failing, { name, message: message(`"${path}"`), path });
  }),
);

void test.each([UnavailableError, MissingError, DeniedError], (Unavailable) =>
  test(`the message of ${Unavailable.name} quotes a text of 32,767 characters whole, and keeps the first 128 of a longer one, which path holds whole`, () => {
    // Arrange
    const longest = 'k'.repeat(32_767);
    const longer = `${longest}z`;

    // Act
    const whole = new Unavailable(longest, new Error('refused'));
    const cut = new Unavailable(longer, new Error('refused'));

    // Assert
    assert.ok(
      whole.message.startsWith(`The database at "${longest}" cannot be opened`),
    );
    assert.ok(
      cut.message.startsWith(
        `The database at "${'k'.repeat(128)}"... cannot be opened`,
      ),
    );
    assert.equal(cut.path, longer);
  }),
);

test('a flat path of 256 MiB (the test takes more than 512 MiB of memory) gives the error, and the process goes on', () => {
  // Arrange: 'a'.repeat(n) is not flat, and does not meet the V8 abort (#10889).
  const path = Buffer.alloc(256 * 1024 * 1024, 97).toString('latin1');

  // Act
  const error = thrown(() => open(path, { readOnly: true }));

  // Assert: the system refuses a path of this length as too long, which is not
  // missing and not denied.
  assert.ok(error instanceof UnavailableError);
  assert.equal(error.name, 'UnavailableError');
  assert.equal(
    error.message.length,
    `The database at "${'a'.repeat(128)}"... cannot be opened: the file is missing, or this process has no access to it. Give the process access, or check the path.`
      .length,
  );
  assert.equal(error.path.length, path.length);
});

function thrown(fail: () => unknown): unknown {
  try {
    fail();
  } catch (error) {
    return error;
  }
  assert.fail('the call did not throw');
}

// Starts a second program that opens the database and takes the write lock.
// It resolves when the lock is held; the program commits when the test lets
// it go.
async function holdWriteLock(path: string) {
  return holdLock(`open(${JSON.stringify(path)})`, 'BEGIN IMMEDIATE');
}

// The child opens the database with the given expression (it can use open,
// the journals, and DatabaseSync of node:sqlite) and runs the statement that
// takes the lock. It holds the lock until the test lets it go, not for a time
// of its own, so a slow test on a busy machine never outlasts it; then it
// ends the transaction with the ending statement.
async function holdLock(opening: string, statement: string, ending = 'COMMIT') {
  const index = new URL('./index.ts', import.meta.url).href;
  const child = spawn(
    process.execPath,
    [
      '--input-type=module',
      '--eval',
      `import { DatabaseSync } from 'node:sqlite';
      import { open, UnchangedJournal } from ${JSON.stringify(index)};
      const owner = ${opening};
      owner.exec(${JSON.stringify(statement)});
      owner.prepare('SELECT count(*) FROM sqlite_schema').get();
      process.stdout.write('locked\\n');
      process.stdin.once('data', () => { owner.exec(${JSON.stringify(ending)}); owner.close(); process.exit(); });`,
    ],
    { stdio: ['pipe', 'pipe', 'inherit'] },
  );
  const exited = once(child, 'exit');
  const chunks: unknown[] = await once(child.stdout, 'data');
  assert.equal(chunks.join(''), 'locked\n');
  const release = async () => {
    if (child.exitCode === null && !child.stdin.writableEnded) {
      child.stdin.end('release\n');
    }
    await exited;
  };
  return { process: child, release, [Symbol.asyncDispose]: release };
}

// The owner under test runs in a program of its own. Its wait for a lock is
// synchronous, so in the test program it would freeze the loop of the tests
// that run beside it. The script calls report(value) once. A journal in
// tellsLock(journal) also tells the test that its WAL step met a lock: SQLite
// authorizes BEGIN EXCLUSIVE, the statement that waits, only after the step
// got SQLITE_BUSY.
function startOwner(script: string) {
  const index = new URL('./index.ts', import.meta.url).href;
  const child = spawn(
    process.execPath,
    [
      '--input-type=module',
      '--eval',
      `import { writeSync } from 'node:fs';
      import { constants } from 'node:sqlite';
      import { open, sqliteResultCode, PersistentWriteAheadLog, WriteAheadLog } from ${JSON.stringify(index)};
      const tellsLock = (journal) => ({
        apply(database) {
          let told = false;
          database.setAuthorizer((action, operation) => {
            if (!told && action === constants.SQLITE_TRANSACTION && operation === 'BEGIN') {
              told = true;
              writeSync(1, 'met the lock\\n');
            }
            return constants.SQLITE_OK;
          });
          journal.apply(database);
          database.setAuthorizer(null);
        },
      });
      const report = (value) => process.stdout.write(JSON.stringify(value) + '\\n');
      await new Promise((resolve) => process.stdout.write('starting\\n', resolve));
      ${script}`,
    ],
    { stdio: ['ignore', 'pipe', 'inherit'] },
  );
  const exited = once(child, 'exit');
  const lines = createInterface({ input: child.stdout })[
    Symbol.asyncIterator
  ]();
  const first = lines.next();
  // Resolves when the owner is about to open the database.
  const starting = async () => {
    assert.equal((await first).value, 'starting');
  };
  return {
    // Resolves when the WAL step of a tellsLock journal has met a lock.
    metLock: async () => {
      await starting();
      assert.equal((await lines.next()).value, 'met the lock');
    },
    report: async (): Promise<unknown> => {
      await starting();
      const [{ value: line }] = await Promise.all([lines.next(), exited]);
      assert.equal(typeof line, 'string', 'the owner reported nothing');
      return JSON.parse(String(line));
    },
  };
}

// A caller without exactOptionalPropertyTypes, or in JavaScript, can give
// timeout: undefined; the child program is such a caller.
void test.each(
  [
    ['an owner that gives no timeout', '{}'],
    ['an owner that gives timeout: undefined', '{ timeout: undefined }'],
    ['a reader that gives no timeout', '{ readOnly: true }'],
    [
      'a reader that gives timeout: undefined',
      '{ readOnly: true, timeout: undefined }',
    ],
  ] as const,
  ([connection, options]) =>
    test(`${connection} has a busy timeout of 5 seconds`, async () => {
      await using dir = await scratchDirectory();
      const path = join(dir.path, 'notes.sqlite');
      open(path).close();

      const timeout = await startOwner(`
        using database = open(${JSON.stringify(path)}, ${options});
        report(database.prepare('PRAGMA busy_timeout').get()?.timeout);`).report();

      assert.equal(timeout, 5000);
    }),
);

test('with timeout 0, an owner fails at once on the write lock of another program', async () => {
  await using dir = await scratchDirectory();
  const path = join(dir.path, 'notes.sqlite');
  open(path).close();
  await using _other = await holdWriteLock(path);

  const outcome = await startOwner(`
    using owner = open(${JSON.stringify(path)}, { timeout: 0 });
    const { timeout: busyTimeout } = owner.prepare('PRAGMA busy_timeout').get();
    try {
      owner.exec('CREATE TABLE notes (title TEXT)');
      report({ busyTimeout, errcode: 'created' });
    } catch (error) {
      report({ busyTimeout, errcode: Error.isError(error) && 'errcode' in error ? error.errcode : String(error) });
    }`).report();

  // At once: the connection waits no time for the lock before it fails.
  assert.deepEqual(outcome, { busyTimeout: 0, errcode: 5 });
});

// Another owner that opens the same new file holds its write lock while its
// WAL step writes the header. A connection of node:sqlite in the rollback
// journal holds that lock with BEGIN IMMEDIATE, for as long as the test needs.
// It rolls back, so the file stays empty and the owner under test writes its
// header, with its own page size.
async function holdWriteLockOfNewFile(path: string) {
  return holdLock(
    `new DatabaseSync(${JSON.stringify(path)})`,
    'BEGIN IMMEDIATE',
    'ROLLBACK',
  );
}

void test.each(
  [
    ['WriteAheadLog', 'new WriteAheadLog({ pageSize: 32768 })'],
    [
      'PersistentWriteAheadLog',
      'new PersistentWriteAheadLog({ pageSize: 32768 })',
    ],
  ] as const,
  ([name, journal]) =>
    test(`${name}: an owner of a new file waits out the write lock of another owner, and gets a write-ahead log with its page size`, async () => {
      await using dir = await scratchDirectory();
      const path = join(dir.path, 'notes.sqlite');
      await using other = await holdWriteLockOfNewFile(path);
      const owner = startOwner(`
        using owner = open(${JSON.stringify(path)}, { journal: tellsLock(${journal}) });
        owner.exec('CREATE TABLE notes (title TEXT)');
        report({
          journal: owner.prepare('PRAGMA journal_mode').get()?.journal_mode,
          pageSize: owner.prepare('PRAGMA page_size').get()?.page_size,
          busyTimeout: owner.prepare('PRAGMA busy_timeout').get()?.timeout,
        });`);
      await owner.metLock();
      await other.release();

      const settings = await owner.report();

      assert.deepEqual(settings, {
        journal: 'wal',
        pageSize: 32768,
        busyTimeout: 5000,
      });
    }),
);

void test.each(
  journals.flatMap(([name]) =>
    [0, 300, 1500].map((timeout) => [name, timeout] as const),
  ),
  ([name, timeout]) =>
    test(`${name} with timeout ${timeout}: an owner of a new file fails with SQLITE_BUSY once the timeout has passed, while another owner holds the write lock`, async () => {
      await using dir = await scratchDirectory();
      const path = join(dir.path, 'notes.sqlite');
      await using _other = await holdWriteLockOfNewFile(path);

      const outcome = await startOwner(`const started = performance.now();
        const gaveUp = () => {
          const waited = performance.now() - started;
          return waited >= ${timeout * 0.8} ? 'after its timeout' : \`after \${waited} ms\`;
        };
        try {
          open(${JSON.stringify(path)}, { journal: new ${name}(), timeout: ${timeout} }).close();
          report('opened');
        } catch (error) {
          report({ code: sqliteResultCode(error)?.code, gaveUp: gaveUp() });
        }`).report();

      assert.deepEqual(outcome, {
        code: SQLITE_BUSY,
        gaveUp: 'after its timeout',
      });
    }),
);

void test.each([':memory:', '', 'file::memory:?cache=shared'], (path) =>
  test(`a database in memory has no file, so it gets no journal, and works: ${JSON.stringify(path)}`, () => {
    using database = open(path);

    database.exec(
      "CREATE TABLE notes (title TEXT); INSERT INTO notes VALUES ('first')",
    );

    assert.deepEqual(
      database
        .prepare('SELECT title FROM notes')
        .all()
        .map((row) => row.title),
      ['first'],
      JSON.stringify(path),
    );
  }),
);

test('open applies a journal that the caller writes', async () => {
  await using dir = await scratchDirectory();
  class Stamped implements Journal {
    apply(database: DatabaseSync): void {
      database.exec('PRAGMA user_version = 7');
    }
  }

  using owner = open(join(dir.path, 'notes.sqlite'), {
    journal: new Stamped(),
  });

  assert.equal(owner.prepare('PRAGMA user_version').get()?.user_version, 7);
});

test('open gives a DatabaseSync, and takes the options and the paths of new DatabaseSync', async () => {
  await using dir = await scratchDirectory();
  const path = join(dir.path, 'notes.sqlite');

  using owner = open(path, { readBigInts: true, returnArrays: true });
  owner.exec('CREATE TABLE notes (id INTEGER); INSERT INTO notes VALUES (1)');

  assert.ok(owner instanceof DatabaseSync);
  assert.deepEqual(owner.prepare('SELECT id FROM notes').get(), [1n]);
  using byUrl = open(pathToFileURL(join(dir.path, 'url.sqlite')));
  assert.equal(byUrl.prepare('PRAGMA journal_mode').get()?.journal_mode, 'wal');
  for (const other of [
    `file:${path}?cache=private`,
    pathToFileURL(path),
    Buffer.from(path),
  ]) {
    using reader = open(other, { readOnly: true });
    assert.equal(
      reader.prepare('SELECT count(*) AS notes FROM notes').get()?.notes,
      1,
      String(other),
    );
  }
});

test('UnchangedJournal opens a lock file that another program holds, with no wait', async () => {
  await using dir = await scratchDirectory();
  const path = join(dir.path, 'lock');
  // A lock file, as @zukhruf/fs holds it: no journal of its own on disk, and
  // an exclusive transaction while it holds the lock.
  await using _other = await holdLock(
    `new DatabaseSync(${JSON.stringify(path)})`,
    'PRAGMA journal_mode = MEMORY; BEGIN EXCLUSIVE',
  );

  using lock = open(path, { journal: new UnchangedJournal(), timeout: 0 });

  assert.equal(lock.location(), path);
});

test('RollbackJournal changes a write-ahead log to the rollback journal, and leaves no -wal or -shm', async () => {
  await using dir = await scratchDirectory();
  const path = join(dir.path, 'staging.sqlite');
  open(path).close();

  {
    using staging = open(path, { journal: new RollbackJournal() });

    assert.equal(
      staging.prepare('PRAGMA journal_mode').get()?.journal_mode,
      'delete',
    );
    assert.equal(staging.prepare('PRAGMA synchronous').get()?.synchronous, 2);
    staging.exec('CREATE TABLE notes (title TEXT)');
  }

  assert.deepEqual(readdirSync(dir.path), ['staging.sqlite']);
});

test('the default journal is a write-ahead log with a size limit, and leaves no -wal or -shm after the last close', async () => {
  await using dir = await scratchDirectory();
  const path = join(dir.path, 'notes.sqlite');
  {
    using owner = open(path);

    assert.equal(
      owner.prepare('PRAGMA journal_mode').get()?.journal_mode,
      'wal',
    );
    assert.equal(
      owner.prepare('PRAGMA journal_size_limit').get()?.journal_size_limit,
      67108864,
    );
    assert.equal(owner.prepare('PRAGMA synchronous').get()?.synchronous, 1);
    owner.exec('CREATE TABLE notes (title TEXT)');
  }

  assert.deepEqual(readdirSync(dir.path), ['notes.sqlite']);
});

test('PersistentWriteAheadLog leaves an empty -wal file after the last close, also after a large commit', async () => {
  await using dir = await scratchDirectory();
  const path = join(dir.path, 'notes.sqlite');
  {
    using owner = open(path, { journal: new PersistentWriteAheadLog() });
    owner.exec(`CREATE TABLE notes (body BLOB);
      INSERT INTO notes VALUES (zeroblob(1048576))`);
    assert.ok(statSync(`${path}-wal`).size > 1048576);
  }

  assert.equal(statSync(`${path}-wal`).size, 0);
});

test('an owner opens a database in a rollback journal that another program reads, and changes it to a write-ahead log', async () => {
  await using dir = await scratchDirectory();
  const path = join(dir.path, 'notes.sqlite');
  {
    using vendor = new DatabaseSync(path);
    vendor.exec('CREATE TABLE notes (title TEXT)');
  }
  // The other program holds a read transaction of the rollback journal.
  await using other = await holdLock(
    `new DatabaseSync(${JSON.stringify(path)}, { readOnly: true })`,
    'BEGIN',
  );
  const owner = startOwner(`
    using owner = open(${JSON.stringify(path)}, { journal: tellsLock(new WriteAheadLog()) });
    report(owner.prepare('PRAGMA journal_mode').get()?.journal_mode);`);
  await owner.metLock();
  await other.release();

  const journal = await owner.report();

  assert.equal(journal, 'wal');
});

// The reader holds its read transaction until the test lets it go, so an open
// that waits for the reader would never settle: the open must give up by
// itself, after its busy timeout, while the reader still reads.
void test.each(
  journals.flatMap(([name]) =>
    [0, 300].map((timeout) => [name, timeout] as const),
  ),
  ([name, timeout]) =>
    test(`${name} with timeout ${timeout}: an owner fails with SQLITE_BUSY once the timeout has passed, while another program keeps reading the database in a rollback journal`, async () => {
      await using dir = await scratchDirectory();
      const path = join(dir.path, 'notes.sqlite');
      {
        using vendor = new DatabaseSync(path);
        vendor.exec('CREATE TABLE notes (title TEXT)');
      }
      await using reader = await holdLock(
        `new DatabaseSync(${JSON.stringify(path)}, { readOnly: true })`,
        'BEGIN',
      );

      const outcome = await startOwner(`const started = performance.now();
        const gaveUp = () => {
          const waited = performance.now() - started;
          return waited >= ${timeout * 0.8} ? 'after its timeout' : \`after \${waited} ms\`;
        };
        try {
          open(${JSON.stringify(path)}, { journal: new ${name}(), timeout: ${timeout} }).close();
          report('opened');
        } catch (error) {
          report({ code: sqliteResultCode(error)?.code, gaveUp: gaveUp() });
        }`).report();

      assert.equal(
        reader.process.exitCode,
        null,
        'the reader let go before the owner gave up',
      );
      assert.deepEqual(outcome, {
        code: SQLITE_BUSY,
        gaveUp: 'after its timeout',
      });
    }),
);

test('after the journal step, the owner can load an extension only when the caller allows it', async () => {
  await using dir = await scratchDirectory();
  const suffix =
    process.platform === 'darwin'
      ? 'dylib'
      : process.platform === 'win32'
        ? 'dll'
        : 'so';
  const library = new URL(
    `../lib/${process.platform}-${process.arch}/persist_wal.${suffix}`,
    import.meta.url,
  );

  {
    using owner = open(join(dir.path, 'closed.sqlite'), {
      journal: new PersistentWriteAheadLog(),
    });
    assert.throws(
      () => owner.loadExtension(fileURLToPath(library)),
      /extension loading is not allowed/,
    );
  }
  using allowed = open(join(dir.path, 'allowed.sqlite'), {
    journal: new PersistentWriteAheadLog(),
    allowExtension: true,
  });
  allowed.loadExtension(fileURLToPath(library));
});

test('the types refuse a journal for a reader and the option open, and take the other options of new DatabaseSync', () => {
  // typecheck proves this test: an @ts-expect-error that has no error fails it.
  const illegal = [
    // @ts-expect-error A reader never changes the journal.
    () => open(':memory:', { readOnly: true, journal: new WriteAheadLog() }),
    // @ts-expect-error open always opens the connection.
    () => open(':memory:', { open: false }),
  ];
  const legal = [
    () => open(':memory:', { readOnly: true, timeout: 1, readBigInts: true }),
    () =>
      open(':memory:', {
        journal: new RollbackJournal(),
        timeout: 0,
        returnArrays: true,
        allowExtension: true,
        enableForeignKeyConstraints: false,
        allowUnknownNamedParameters: true,
      }),
  ];

  assert.equal(illegal.length, 2);
  for (const make of legal) make().close();
});

void test.each(
  [
    ['WriteAheadLog', () => new WriteAheadLog({ pageSize: 32768 })],
    [
      'PersistentWriteAheadLog',
      () => new PersistentWriteAheadLog({ pageSize: 32768 }),
    ],
  ] as const,
  ([name, journal]) =>
    test(`${name} with a page size gives a new file that page size, in a write-ahead log`, async () => {
      await using dir = await scratchDirectory();

      using owner = open(join(dir.path, 'vectors.sqlite'), {
        journal: journal(),
      });

      assert.equal(owner.prepare('PRAGMA page_size').get()?.page_size, 32768);
      assert.equal(
        owner.prepare('PRAGMA journal_mode').get()?.journal_mode,
        'wal',
      );
    }),
);

const synchronousJournals = [
  [
    'WriteAheadLog',
    (options?: { readonly synchronous: 'full' }) => new WriteAheadLog(options),
  ],
  [
    'PersistentWriteAheadLog',
    (options?: { readonly synchronous: 'full' }) =>
      new PersistentWriteAheadLog(options),
  ],
] as const;

void test.each(synchronousJournals, ([name, journal]) =>
  test(`${name} syncs at WAL checkpoints by default, so a commit does not wait for the disk`, async () => {
    await using dir = await scratchDirectory();

    using owner = open(join(dir.path, 'notes.sqlite'), { journal: journal() });

    assert.equal(owner.prepare('PRAGMA synchronous').get()?.synchronous, 1);
  }),
);

void test.each(synchronousJournals, ([name, journal]) =>
  test(`${name} with synchronous 'full' syncs at each commit, so a commit survives a power loss`, async () => {
    await using dir = await scratchDirectory();

    using owner = open(join(dir.path, 'jobs.sqlite'), {
      journal: journal({ synchronous: 'full' }),
    });

    assert.equal(owner.prepare('PRAGMA synchronous').get()?.synchronous, 2);
  }),
);

test('a page size does not change an existing write-ahead log, which keeps its own page size', async () => {
  await using dir = await scratchDirectory();
  const path = join(dir.path, 'vectors.sqlite');
  {
    using first = open(path);
    first.exec('CREATE TABLE vectors (id INTEGER)');
  }

  using owner = open(path, { journal: new WriteAheadLog({ pageSize: 32768 }) });

  assert.equal(owner.prepare('PRAGMA page_size').get()?.page_size, 4096);
});

void test.each(
  [':memory:', '', 'file::memory:', 'file:notes?mode=memory'],
  (name) =>
    test(`the owner opens the database in memory ${JSON.stringify(name)} with extension loading only when the caller asks`, () => {
      using closed = open(name);
      using asked = open(name, { allowExtension: true });

      assert.throws(() => closed.enableLoadExtension(true), {
        code: 'ERR_INVALID_STATE',
      });
      asked.enableLoadExtension(true);
    }),
);

test("the owner opens ':memory:' under the permission model of Node, which refuses extension loading", () => {
  const index = new URL('./index.ts', import.meta.url).href;
  const child = spawnSync(
    process.execPath,
    [
      '--permission',
      '--allow-fs-read=*',
      '--input-type=module',
      '--eval',
      `import { open } from ${JSON.stringify(index)};
      using database = open(':memory:');
      database.exec('CREATE TABLE notes (title TEXT)');
      process.stdout.write(String(database.prepare('SELECT count(*) AS n FROM notes').get().n));`,
    ],
    { encoding: 'utf8' },
  );

  assert.equal(child.stderr, '');
  assert.equal(child.stdout, '0');
});
