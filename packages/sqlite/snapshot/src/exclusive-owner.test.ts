import assert from 'node:assert/strict';
import { hash } from 'node:crypto';
import {
  chmod,
  mkdir,
  readFile,
  readdir,
  stat,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';

import { TemporaryFiles } from '@zukhruf/fs';
import { Command, NodeCommand } from '@zukhruf/process';
import { RollbackJournal, open } from '@zukhruf/sqlite-open';

import { DatabaseChangingError, Snapshot } from './index.ts';

// A database with two committed visits, as its owner leaves it between runs.
// The owner keeps a rollback journal, as Chromium keeps its History.
function created(path: string) {
  using database = open(path, { journal: new RollbackJournal() });
  database.exec(`
    CREATE TABLE visits (id INTEGER PRIMARY KEY, url TEXT);
    INSERT INTO visits (url) VALUES ('one'), ('two');
  `);
}

// The owner commits a third visit and 3,000 pages, then, in a transaction it
// never commits, rewrites every page and adds many visits. Its cache holds one
// page, so SQLite spills the uncommitted pages into the database file, the
// rewritten pages too, and keeps the committed ones in a hot journal.
const spillsUncommitted = `
  owner.exec('PRAGMA cache_size = 1');
  owner.exec("INSERT INTO visits (url) VALUES ('three')");
  owner.exec('CREATE TABLE pages (id INTEGER PRIMARY KEY, body TEXT)');
  owner.exec('BEGIN');
  const page = owner.prepare('INSERT INTO pages (body) VALUES (?)');
  for (let row = 0; row < 3000; row++) page.run('committed ' + 'x'.repeat(200));
  owner.exec('COMMIT');
  owner.exec('BEGIN');
  owner.exec("UPDATE pages SET body = 'uncommitted'");
  const insert = owner.prepare('INSERT INTO visits (url) VALUES (?)');
  for (let row = 0; row < 5000; row++) insert.run('uncommitted ' + 'x'.repeat(500));
`;

// The pages that the snapshot reads as the owner committed them.
const committedPages = (snapshot: Snapshot) =>
  snapshot.all(
    "SELECT count(*) AS pages FROM pages WHERE body LIKE 'committed %'",
  )[0]?.pages;

// Another process that holds the database in SQLite's exclusive locking mode,
// as Chromium holds its History, after it runs work. A process of its own,
// because SQLite does not lock out a second connection of the same process.
async function startOwner(path: string, work: string) {
  const source = `
    import { DatabaseSync } from 'node:sqlite';
    const owner = new DatabaseSync(${JSON.stringify(path)});
    owner.exec('PRAGMA locking_mode = EXCLUSIVE');
    ${work}
    console.log('holding');
    setInterval(() => owner, 1000);
  `;
  const owner = await new Command(
    process.execPath,
    ['--input-type=module', '--eval', source],
    { name: 'owner', env: process.env, clock: globalThis },
  ).start({ stdin: 'ignore', ready: { line: 'holding' }, stderr: 'inherit' });
  return {
    async kill() {
      owner.signal('SIGKILL');
      await owner.ended;
    },
    [Symbol.asyncDispose]: () => owner[Symbol.asyncDispose](),
  };
}

const digest = async (path: string) => hash('sha256', await readFile(path));

const isCopy = (name: string) => name.startsWith('zukhruf-snapshot-');

// The tests of a file run at the same time (ADR 0026 of @zukhruf/nx), so a
// test that counts copies runs its snapshots in a Node.js of its own whose
// temporary folder is a fresh folder of the test: os.tmpdir() reads TMPDIR,
// and TMP and TEMP on Windows. Only the copies of the test land there.
// `work` is the body of an async function; it may call copies() and
// failure(error), and returns what the test reads, as JSON.
async function readIn(
  temporary: string,
  work: string,
): Promise<{ read: unknown; copies: string[] }> {
  await mkdir(temporary);
  const source = `
    import { readdirSync } from 'node:fs';
    import { tmpdir } from 'node:os';
    import {
      DatabaseChangingError,
      MissingColumnsError,
      Snapshot,
      UnavailableError,
    } from ${JSON.stringify(import.meta.resolve('./index.ts'))};
    const copies = () =>
      readdirSync(tmpdir()).filter((name) => name.startsWith('zukhruf-snapshot-'));
    const failure = (error) => {
      for (const type of [DatabaseChangingError, MissingColumnsError, UnavailableError])
        if (error instanceof type)
          return { failed: type.name, path: error.path, missing: error.missing };
      throw error;
    };
    const read = await (async () => { ${work} })();
    console.log(JSON.stringify(read ?? null));
  `;
  const { exitCode, stdout, stderr } = await new NodeCommand(source, {
    name: 'reader',
    env: { ...process.env, TMPDIR: temporary, TMP: temporary, TEMP: temporary },
    clock: globalThis,
    nodeOptions: ['--conditions=@zukhruf/source'],
  }).run();
  assert.equal(exitCode, 0, stderr);
  const read: unknown = JSON.parse(stdout);
  return { read, copies: (await readdir(temporary)).filter(isCopy) };
}

const urls = (snapshot: Snapshot) =>
  snapshot.all('SELECT url FROM visits ORDER BY id').map(({ url }) => url);

test('a hot journal that a dead owner left stays as it is, and the snapshot reads the committed rows', async () => {
  await using dir = await new TemporaryFiles().directory('exclusive-');
  const path = join(dir.path, 'History');
  created(path);
  {
    await using owner = await startOwner(path, spillsUncommitted);
    await owner.kill();
  }
  const database = await digest(path);
  const journal = await digest(`${path}-journal`);

  {
    using snapshot = await Snapshot.ofExclusiveOwner(path);

    assert.deepEqual(urls(snapshot), ['one', 'two', 'three']);
    assert.equal(committedPages(snapshot), 3000);
  }
  assert.equal(await digest(path), database);
  assert.equal(await digest(`${path}-journal`), journal);
});

test('an owner that holds the database locks out a plain snapshot, and a snapshot of an exclusive owner reads its commits', async () => {
  await using dir = await new TemporaryFiles().directory('exclusive-');
  const path = join(dir.path, 'History');
  created(path);
  await using _owner = await startOwner(
    path,
    `owner.exec("INSERT INTO visits (url) VALUES ('three')");`,
  );

  assert.throws(() => new Snapshot(path), { errcode: 5 });
  using snapshot = await Snapshot.ofExclusiveOwner(path);

  assert.deepEqual(urls(snapshot), ['one', 'two', 'three']);
});

test('with timeout 0, a snapshot fails at once on the lock of an exclusive owner', async () => {
  await using dir = await new TemporaryFiles().directory('exclusive-');
  const path = join(dir.path, 'History');
  created(path);
  // At once: the connection waits no time for a lock before it fails.
  {
    using unlocked = new Snapshot(path, { timeout: 0 });
    assert.equal(unlocked.all('PRAGMA busy_timeout')[0]?.timeout, 0);
  }
  await using _owner = await startOwner(
    path,
    `owner.exec("INSERT INTO visits (url) VALUES ('three')");`,
  );

  assert.throws(() => new Snapshot(path, { timeout: 0 }), { errcode: 5 });
});

test('a transaction that the owner has not committed is not read, also when its pages are in the database file', async () => {
  await using dir = await new TemporaryFiles().directory('exclusive-');
  const path = join(dir.path, 'History');
  created(path);
  await using _owner = await startOwner(path, spillsUncommitted);
  assert.ok(
    (await stat(path)).size > 1_000_000,
    'The owner kept its uncommitted pages out of the database file',
  );

  using snapshot = await Snapshot.ofExclusiveOwner(path);

  assert.deepEqual(urls(snapshot), ['one', 'two', 'three']);
  assert.equal(committedPages(snapshot), 3000);
  assert.equal(
    snapshot.all('PRAGMA integrity_check')[0]?.integrity_check,
    'ok',
  );
});

test('while the owner commits now and then, each snapshot holds whole commits', async () => {
  await using dir = await new TemporaryFiles().directory('exclusive-');
  const path = join(dir.path, 'History');
  created(path);
  await using _owner = await startOwner(
    path,
    `owner.exec('CREATE TABLE pages (id INTEGER PRIMARY KEY)');
    owner.exec('INSERT INTO pages DEFAULT VALUES; INSERT INTO pages DEFAULT VALUES');
    setInterval(() => {
      owner.exec('BEGIN');
      owner.exec("INSERT INTO visits (url) VALUES ('visit')");
      owner.exec('INSERT INTO pages DEFAULT VALUES');
      owner.exec('COMMIT');
    }, 3);`,
  );

  const visits: unknown[] = [];
  const pages: unknown[] = [];
  for (let snapshots = 0; snapshots < 50; snapshots++) {
    let snapshot: Snapshot;
    try {
      snapshot = await Snapshot.ofExclusiveOwner(path);
    } catch (error) {
      if (error instanceof DatabaseChangingError) continue;
      throw error;
    }
    using _snapshot = snapshot;
    const [counts] = snapshot.all(
      'SELECT (SELECT count(*) FROM visits) AS visits, (SELECT count(*) FROM pages) AS pages',
    );
    visits.push(counts?.visits);
    pages.push(counts?.pages);
  }

  assert.ok(visits.length > 0, 'No snapshot was read');
  assert.deepEqual(visits, pages);
});

// The owner never stops on its own, but the system still pauses it now and
// then, and a copy in a pause holds one whole commit. So each snapshot either
// reads one commit or fails with DatabaseChangingError; which one is up to
// the system.
test('while the owner commits without end, each snapshot reads one commit or fails with DatabaseChangingError, and leaves no copy', async () => {
  await using dir = await new TemporaryFiles().directory('exclusive-');
  const path = join(dir.path, 'History');
  created(path);
  await using _owner = await startOwner(
    path,
    // It says that it holds the database with a write that blocks, then
    // commits the visit count as the title of one visit, without end.
    `owner.exec('PRAGMA synchronous = OFF');
    owner.exec('CREATE TABLE commits (n INTEGER)');
    owner.exec("BEGIN; INSERT INTO commits VALUES (0); UPDATE visits SET url = '0' WHERE id = 1; COMMIT");
    const { writeSync } = await import('node:fs');
    writeSync(1, 'holding\\n');
    for (let n = 1; ; n++) {
      owner.exec('BEGIN');
      owner.exec("UPDATE visits SET url = '" + n + "' WHERE id = 1");
      owner.exec('UPDATE commits SET n = ' + n);
      owner.exec('COMMIT');
    }`,
  );

  const { read, copies } = await readIn(
    join(dir.path, 'temporary'),
    `const reads = [];
    for (let snapshots = 0; snapshots < 30; snapshots++) {
      let snapshot;
      try {
        snapshot = await Snapshot.ofExclusiveOwner(${JSON.stringify(path)});
      } catch (error) {
        reads.push(failure(error));
        continue;
      }
      using _snapshot = snapshot;
      reads.push(snapshot.all(
        'SELECT (SELECT url FROM visits WHERE id = 1) AS url, (SELECT n FROM commits) AS n',
      )[0]);
    }
    return reads;`,
  );

  assert.ok(Array.isArray(read));
  const outcomes: unknown[] = read;
  assert.equal(outcomes.length, 30);
  assert.deepEqual(
    outcomes,
    outcomes.map((outcome) =>
      typeof outcome === 'object' && outcome !== null && 'n' in outcome
        ? { url: String(outcome.n), n: outcome.n }
        : { failed: 'DatabaseChangingError', path },
    ),
  );
  assert.deepEqual(copies, []);
});

test('a missing database is the UnavailableError of @zukhruf/sqlite-open, and leaves no copy', async () => {
  await using dir = await new TemporaryFiles().directory('exclusive-');
  const path = join(dir.path, 'missing', 'History');

  const { read, copies } = await readIn(
    join(dir.path, 'temporary'),
    `try {
      await Snapshot.ofExclusiveOwner(${JSON.stringify(path)});
    } catch (error) {
      return failure(error);
    }`,
  );

  assert.deepEqual(read, { failed: 'UnavailableError', path });
  assert.deepEqual(copies, []);
});

test('a layout without a required column names the database of the owner, and the snapshot removes its copy', async () => {
  await using dir = await new TemporaryFiles().directory('exclusive-');
  const path = join(dir.path, 'History');
  created(path);

  const { read, copies } = await readIn(
    join(dir.path, 'temporary'),
    `const snapshot = await Snapshot.ofExclusiveOwner(${JSON.stringify(path)});
    try {
      snapshot.requireColumns({ visits: ['url', 'visit_time'] });
    } catch (error) {
      return failure(error);
    }`,
  );

  assert.deepEqual(read, {
    failed: 'MissingColumnsError',
    path,
    missing: ['visits.visit_time'],
  });
  assert.deepEqual(copies, []);
});

test('a disposed snapshot of an exclusive owner leaves no copy', async () => {
  await using dir = await new TemporaryFiles().directory('exclusive-');
  const path = join(dir.path, 'History');
  created(path);

  const { read, copies } = await readIn(
    join(dir.path, 'temporary'),
    `using snapshot = await Snapshot.ofExclusiveOwner(${JSON.stringify(path)});
    return {
      urls: snapshot.all('SELECT url FROM visits ORDER BY id').map(({ url }) => url),
      copies: copies().length,
    };`,
  );

  assert.deepEqual(read, { urls: ['one', 'two'], copies: 1 });
  assert.deepEqual(copies, []);
});

test('a snapshot of an exclusive owner whose read hits a corrupt page leaves no copy', async () => {
  await using dir = await new TemporaryFiles().directory('exclusive-');
  const path = join(dir.path, 'History');
  created(path);
  const database = open(path, { journal: new RollbackJournal() });
  const size = Number(database.prepare('PRAGMA page_size').get()?.page_size);
  const root = Number(
    database
      .prepare("SELECT rootpage FROM sqlite_schema WHERE name = 'visits'")
      .get()?.rootpage,
  );
  database.close();
  // Fills the b-tree page of visits with 0xff, so a scan of it is SQLITE_CORRUPT.
  const bytes = await readFile(path);
  bytes.fill(0xff, (root - 1) * size, root * size);
  await writeFile(path, bytes);

  const { read, copies } = await readIn(
    join(dir.path, 'temporary'),
    `const snapshot = await Snapshot.ofExclusiveOwner(${JSON.stringify(path)});
    try {
      using read = snapshot;
      read.all('SELECT url FROM visits ORDER BY id');
    } catch (error) {
      return { errcode: Error.isError(error) ? error.errcode : undefined };
    }`,
  );

  assert.deepEqual(read, { errcode: 11 });
  assert.deepEqual(copies, []);
});

test(
  'a database in a folder that the process may not search is the UnavailableError of @zukhruf/sqlite-open, and leaves no copy',
  { skip: process.platform === 'win32' || process.getuid?.() === 0 },
  async () => {
    await using dir = await new TemporaryFiles().directory('exclusive-');
    const folder = join(dir.path, 'denied');
    await mkdir(folder);
    const path = join(folder, 'History');
    created(path);
    await chmod(folder, 0o000);
    let reading;
    try {
      reading = await readIn(
        join(dir.path, 'temporary'),
        `try {
          await Snapshot.ofExclusiveOwner(${JSON.stringify(path)});
        } catch (error) {
          return failure(error);
        }`,
      );
    } finally {
      await chmod(folder, 0o700);
    }

    assert.deepEqual(reading.read, { failed: 'UnavailableError', path });
    assert.deepEqual(reading.copies, []);
  },
);
