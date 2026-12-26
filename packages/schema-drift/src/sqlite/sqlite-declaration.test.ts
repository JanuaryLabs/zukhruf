import assert from 'node:assert/strict';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

import * as sqliteVec from 'sqlite-vec';

import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';
import { open } from '@zukhruf/sqlite-open';

import { SchemaDriftError } from '../index.ts';
import { SqliteDeclaration } from '../sqlite.ts';

// The objects a database stores, as sqlite_schema keeps their CREATE text.
function stored(database: DatabaseSync): Record<string, unknown>[] {
  return database
    .prepare(
      "SELECT type, name, sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY name",
    )
    .all()
    .map((row) => ({ ...row }));
}

// The ledger table, as the first apply makes it.
const ledgerTable = {
  type: 'table',
  name: 'zukhruf_schema_drift',
  sql: "CREATE TABLE zukhruf_schema_drift (name TEXT NOT NULL COLLATE NOCASE, kind TEXT NOT NULL, owner TEXT NOT NULL, applied_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ')), PRIMARY KEY (kind, name)) STRICT, WITHOUT ROWID",
};

function count(database: DatabaseSync, table: string): number {
  return Number(
    database.prepare(`SELECT count(*) AS n FROM ${table}`).get()?.n,
  );
}

test('a new database stores none of a declaration, and apply creates each object as declared', async () => {
  await using scratch = await new TemporaryFiles().directory('drift-');
  using database = open(join(scratch.path, 'data.sqlite'));
  const declaration = new SqliteDeclaration(
    [
      'CREATE TABLE IF NOT EXISTS   events (at TEXT NOT NULL, kind TEXT) STRICT',
      'CREATE INDEX IF NOT EXISTS events_at ON events (at)',
    ],
    { name: 'test' },
  );

  assert.equal(declaration.drift(database).drift, 'missing');
  declaration.apply(database, { rows: 'replace' });

  assert.equal(declaration.drift(database).drift, 'fits');
  assert.deepEqual(stored(database), [
    {
      type: 'table',
      name: 'events',
      sql: 'CREATE TABLE events (at TEXT NOT NULL, kind TEXT) STRICT',
    },
    {
      type: 'index',
      name: 'events_at',
      sql: 'CREATE INDEX events_at ON events (at)',
    },
    ledgerTable,
  ]);
});

test('a database that stores every object as declared fits, and apply keeps its rows', async () => {
  await using scratch = await new TemporaryFiles().directory('drift-');
  using database = open(join(scratch.path, 'data.sqlite'));
  database.exec(`CREATE TABLE events (at TEXT NOT NULL) STRICT;
    INSERT INTO events VALUES ('2026-10-15')`);
  const declaration = new SqliteDeclaration(
    ['CREATE TABLE IF NOT EXISTS events (at TEXT NOT NULL) STRICT'],
    { name: 'test' },
  );

  declaration.apply(database, { rows: 'replace' });

  assert.equal(declaration.drift(database).drift, 'fits');
  assert.equal(count(database, 'events'), 1);
});

void test.each(
  [
    {
      name: 'its columns differ',
      older: 'CREATE TABLE parents (id INTEGER PRIMARY KEY) STRICT',
    },
    {
      name: 'its CHECK differs',
      older:
        "CREATE TABLE parents (id INTEGER PRIMARY KEY, status TEXT CHECK (status IN ('a'))) STRICT",
    },
  ],
  ({ name, older }) =>
    test(`a table whose columns or CHECK differ from its declaration is stale, and apply replaces the whole declaration without its rows: ${name}`, async () => {
      await using scratch = await new TemporaryFiles().directory('drift-');
      using database = open(join(scratch.path, 'data.sqlite'));
      database.exec(`${older};
      CREATE TABLE children (parent INTEGER NOT NULL REFERENCES parents (id)) STRICT;
      INSERT INTO parents (id) VALUES (1);
      INSERT INTO children VALUES (1)`);
      const declaration = new SqliteDeclaration(
        [
          "CREATE TABLE parents (id INTEGER PRIMARY KEY, status TEXT CHECK (status IN ('a', 'b'))) STRICT",
          'CREATE TABLE children (parent INTEGER NOT NULL REFERENCES parents (id)) STRICT',
        ],
        { name: 'test' },
      );

      assert.equal(declaration.drift(database).drift, 'stale');
      declaration.apply(database, { rows: 'replace' });

      assert.equal(declaration.drift(database).drift, 'fits');
      assert.equal(count(database, 'parents'), 0);
      assert.equal(count(database, 'children'), 0);
    }),
);

test('a database that stores some objects of a declaration but not others has drifted, and apply creates only the missing ones', async () => {
  await using scratch = await new TemporaryFiles().directory('drift-');
  using database = open(join(scratch.path, 'data.sqlite'));
  database.exec(`CREATE TABLE attempts (id INTEGER PRIMARY KEY) STRICT;
    INSERT INTO attempts VALUES (7)`);
  const declaration = new SqliteDeclaration(
    [
      'CREATE TABLE attempts (id INTEGER PRIMARY KEY) STRICT',
      'CREATE TABLE checks (stream TEXT PRIMARY KEY) STRICT',
      'CREATE VIEW latest AS SELECT max(id) AS id FROM attempts',
    ],
    { name: 'test' },
  );

  assert.equal(declaration.drift(database).drift, 'stale');
  declaration.apply(database, { rows: 'replace' });

  assert.equal(declaration.drift(database).drift, 'fits');
  assert.deepEqual(
    database
      .prepare('SELECT id FROM latest')
      .all()
      .map(({ id }) => id),
    [7],
  );
});

test('a view whose query differs from its declaration is stale', async () => {
  await using scratch = await new TemporaryFiles().directory('drift-');
  using database = open(join(scratch.path, 'data.sqlite'));
  database.exec(`CREATE TABLE attempts (id INTEGER, at TEXT) STRICT;
    CREATE VIEW latest AS SELECT id FROM attempts`);

  const declaration = new SqliteDeclaration(
    [
      'CREATE TABLE attempts (id INTEGER, at TEXT) STRICT',
      'CREATE VIEW latest AS SELECT id, at FROM attempts',
    ],
    { name: 'test' },
  );

  assert.equal(declaration.drift(database).drift, 'stale');
});

void test.each(
  [
    {
      name: 'a line comment that changed',
      older: `CREATE TABLE jobs (
        -- plans.js:871-880
        id TEXT PRIMARY KEY
      ) STRICT`,
      newer: `CREATE TABLE jobs (
        -- plans.js:888-897
        id TEXT PRIMARY KEY
      ) STRICT`,
    },
    {
      name: 'a block comment that spans more lines',
      older: 'CREATE TABLE jobs (/* the key */ id TEXT PRIMARY KEY) STRICT',
      newer: `CREATE TABLE jobs (/* the key
        of a job */ id TEXT PRIMARY KEY) STRICT`,
    },
    {
      name: 'an empty block comment that becomes a line comment',
      older: 'CREATE TABLE jobs (id TEXT/**/PRIMARY KEY) STRICT',
      newer: `CREATE TABLE jobs (id TEXT -- the key
        PRIMARY KEY) STRICT`,
    },
  ],
  ({ name, older, newer }) =>
    test(`a table whose stored text differs from its declaration only in comments fits, and apply keeps the stored text and the rows: ${name}`, async () => {
      await using scratch = await new TemporaryFiles().directory('drift-');
      using database = open(join(scratch.path, 'data.sqlite'));
      new SqliteDeclaration([older], { name: 'test' }).apply(database, {
        rows: 'replace',
      });
      database.exec("INSERT INTO jobs VALUES ('a')");
      const before = stored(database);
      const declaration = new SqliteDeclaration([newer], { name: 'test' });

      assert.equal(declaration.drift(database).drift, 'fits', newer);
      declaration.apply(database, { rows: 'replace' });

      assert.deepEqual(stored(database), before);
      assert.equal(count(database, 'jobs'), 1);
    }),
);

void test.each(
  [
    {
      name: 'line breaks, a tab and more spaces',
      older:
        "CREATE TABLE jobs (id TEXT PRIMARY KEY, state TEXT NOT NULL DEFAULT 'created') STRICT",
      newer: `CREATE TABLE jobs (
        id   TEXT PRIMARY KEY,
\tstate TEXT NOT NULL
          DEFAULT 'created'
      )   STRICT`,
    },
    {
      name: 'no spaces around parentheses and commas',
      older: 'CREATE TABLE jobs ( id TEXT , n INT CHECK ( n > 0 ) ) STRICT',
      newer: 'CREATE TABLE jobs(id TEXT,n INT CHECK(n > 0))STRICT',
    },
  ],
  ({ name, older, newer }) =>
    test(`a table whose stored text differs from its declaration only in the spaces and line breaks between tokens fits: ${name}`, async () => {
      await using scratch = await new TemporaryFiles().directory('drift-');
      using database = open(join(scratch.path, 'data.sqlite'));
      new SqliteDeclaration([older], { name: 'test' }).apply(database, {
        rows: 'replace',
      });
      const declaration = new SqliteDeclaration([newer], { name: 'test' });

      assert.equal(declaration.drift(database).drift, 'fits', newer);
    }),
);

test('with rows keep, apply rebuilds the table whose column changed, and a table whose comment changed keeps its stored text and its rows', async () => {
  await using scratch = await new TemporaryFiles().directory('drift-');
  using database = open(join(scratch.path, 'data.sqlite'));
  new SqliteDeclaration(
    [
      'CREATE TABLE runs (id INTEGER PRIMARY KEY) STRICT',
      `CREATE TABLE notes (
        -- plans.js:871-880
        body TEXT
      ) STRICT`,
    ],
    { name: 'test' },
  ).apply(database, { rows: 'keep' });
  database.exec(`INSERT INTO runs VALUES (1);
    INSERT INTO notes VALUES ('kept')`);
  const notes = stored(database).find(({ name }) => name === 'notes');
  const declaration = new SqliteDeclaration(
    [
      'CREATE TABLE runs (id INTEGER PRIMARY KEY, name TEXT) STRICT',
      `CREATE TABLE notes (
        -- plans.js:888-897
        body TEXT
      ) STRICT`,
    ],
    { name: 'test' },
  );

  assert.equal(declaration.drift(database).drift, 'stale');
  declaration.apply(database, { rows: 'keep' });

  assert.equal(declaration.drift(database).drift, 'fits');
  assert.deepEqual(stored(database), [
    notes,
    {
      type: 'table',
      name: 'runs',
      sql: 'CREATE TABLE runs (id INTEGER PRIMARY KEY, name TEXT) STRICT',
    },
    ledgerTable,
  ]);
  assert.deepEqual(rows(database, 'SELECT * FROM notes'), [{ body: 'kept' }]);
  assert.deepEqual(rows(database, 'SELECT * FROM runs'), [
    { id: 1, name: null },
  ]);
});

void test.each(
  [
    {
      name: 'a -- inside a string',
      older: "CREATE TABLE jobs (state TEXT DEFAULT 'a -- b') STRICT",
      newer: "CREATE TABLE jobs (state TEXT DEFAULT 'a -- c') STRICT",
    },
    {
      name: 'a -- inside a string with an escaped quote',
      older: "CREATE TABLE jobs (state TEXT DEFAULT 'it''s -- b') STRICT",
      newer: "CREATE TABLE jobs (state TEXT DEFAULT 'it''s -- c') STRICT",
    },
    {
      name: 'a /* */ inside a string',
      older: "CREATE TABLE jobs (state TEXT DEFAULT 'a /* b */ c') STRICT",
      newer: "CREATE TABLE jobs (state TEXT DEFAULT 'a /* b */ d') STRICT",
    },
    {
      name: 'two spaces inside a string',
      older: "CREATE TABLE jobs (state TEXT DEFAULT 'a b') STRICT",
      newer: "CREATE TABLE jobs (state TEXT DEFAULT 'a  b') STRICT",
    },
    {
      name: 'two spaces inside a double-quoted name',
      older: 'CREATE TABLE jobs ("the state" TEXT) STRICT',
      newer: 'CREATE TABLE jobs ("the  state" TEXT) STRICT',
    },
    {
      name: 'a -- inside a double-quoted name with an escaped quote',
      older: 'CREATE TABLE jobs ("a"" -- b" TEXT) STRICT',
      newer: 'CREATE TABLE jobs ("a"" -- c" TEXT) STRICT',
    },
    {
      name: 'two spaces inside a backquoted name',
      older: 'CREATE TABLE jobs (`the state` TEXT) STRICT',
      newer: 'CREATE TABLE jobs (`the  state` TEXT) STRICT',
    },
    {
      name: 'a /* */ inside a backquoted name with an escaped backquote',
      older: 'CREATE TABLE jobs (`a`` /* b */` TEXT) STRICT',
      newer: 'CREATE TABLE jobs (`a`` /* c */` TEXT) STRICT',
    },
    {
      name: 'two spaces inside a bracketed name',
      older: 'CREATE TABLE jobs ([the state] TEXT) STRICT',
      newer: 'CREATE TABLE jobs ([the  state] TEXT) STRICT',
    },
    {
      name: 'a bare name that becomes double-quoted',
      older: 'CREATE TABLE jobs (state TEXT) STRICT',
      newer: 'CREATE TABLE jobs ("state" TEXT) STRICT',
    },
    {
      name: 'a double-quoted name that becomes bracketed',
      older: 'CREATE TABLE jobs ("state" TEXT) STRICT',
      newer: 'CREATE TABLE jobs ([state] TEXT) STRICT',
    },
    {
      name: 'a bare name that becomes backquoted',
      older: 'CREATE TABLE jobs (state TEXT) STRICT',
      newer: 'CREATE TABLE jobs (`state` TEXT) STRICT',
    },
    {
      name: 'a bare name that becomes bracketed',
      older: 'CREATE TABLE jobs (state TEXT) STRICT',
      newer: 'CREATE TABLE jobs ([state] TEXT) STRICT',
    },
    {
      name: 'a type whose case changed',
      older: 'CREATE TABLE jobs (state TEXT) STRICT',
      newer: 'CREATE TABLE jobs (state text) STRICT',
    },
    {
      name: 'two tokens joined into one',
      older: 'CREATE TABLE jobs (id INT, state TEXT)',
      newer: 'CREATE TABLE jobs (id INT, stateTEXT)',
    },
    {
      name: 'a column added beside a line comment',
      older: `CREATE TABLE jobs (
        -- the key
        id TEXT
      ) STRICT`,
      newer: `CREATE TABLE jobs (
        -- the key, and the state
        id TEXT,
        state TEXT
      ) STRICT`,
    },
    {
      name: 'a CHECK changed beside a block comment',
      older: `CREATE TABLE jobs (
        n INT /* above 0 */ CHECK (n > 0)
      ) STRICT`,
      newer: `CREATE TABLE jobs (
        n INT /* above 1 */ CHECK (n > 1)
      ) STRICT`,
    },
  ],
  ({ name, older, newer }) =>
    test(`a change inside a string, a quoted name or a token, or a change of a column or a constraint beside a comment, is stale: ${name}`, async () => {
      await using scratch = await new TemporaryFiles().directory('drift-');
      using database = open(join(scratch.path, 'data.sqlite'));
      new SqliteDeclaration([older], { name: 'test' }).apply(database, {
        rows: 'replace',
      });
      const declaration = new SqliteDeclaration([newer], { name: 'test' });

      assert.equal(declaration.drift(database).drift, 'stale', newer);
    }),
);

test('drift reads a database opened read-only and changes nothing', async () => {
  await using scratch = await new TemporaryFiles().directory('drift-');
  const path = join(scratch.path, 'data.sqlite');
  {
    using writer = open(path);
    writer.exec('CREATE TABLE events (at TEXT) STRICT');
  }
  using reader = open(path, { readOnly: true });
  const declaration = new SqliteDeclaration(
    ['CREATE TABLE events (at TEXT NOT NULL) STRICT'],
    { name: 'test' },
  );

  assert.equal(declaration.drift(reader).drift, 'stale');
  assert.deepEqual(stored(reader), [
    {
      type: 'table',
      name: 'events',
      sql: 'CREATE TABLE events (at TEXT) STRICT',
    },
  ]);
});

test("apply inside the caller's transaction is undone when the caller rolls back", async () => {
  await using scratch = await new TemporaryFiles().directory('drift-');
  using database = open(join(scratch.path, 'data.sqlite'));
  database.exec('CREATE TABLE events (at TEXT) STRICT');
  const declaration = new SqliteDeclaration(
    ['CREATE TABLE events (at TEXT NOT NULL) STRICT'],
    { name: 'test' },
  );

  database.exec('BEGIN IMMEDIATE');
  declaration.apply(database, { rows: 'replace' });
  assert.equal(declaration.drift(database).drift, 'fits');
  database.exec('ROLLBACK');

  assert.equal(declaration.drift(database).drift, 'stale');
});

test('apply leaves every table the declaration does not name, with its rows', async () => {
  await using scratch = await new TemporaryFiles().directory('drift-');
  using database = open(join(scratch.path, 'data.sqlite'));
  database.exec(`CREATE TABLE events (at TEXT) STRICT;
    CREATE TABLE notes (body TEXT) STRICT;
    INSERT INTO notes VALUES ('kept')`);
  const declaration = new SqliteDeclaration(
    ['CREATE TABLE events (at TEXT NOT NULL) STRICT'],
    { name: 'test' },
  );

  declaration.apply(database, { rows: 'replace' });

  assert.equal(count(database, 'notes'), 1);
});

test('a declaration that cannot stand alone in an empty database fails when it is made, with the error of SQLite', () => {
  assert.throws(
    () =>
      new SqliteDeclaration(
        [
          'CREATE TRIGGER events_deleted AFTER DELETE ON events BEGIN SELECT 1; END',
        ],
        { name: 'test' },
      ),
    /no such table: main\.events/,
  );
});

test("apply inside the caller's transaction fails with the error that made SQLite end that transaction", async () => {
  await using scratch = await new TemporaryFiles().directory('drift-');
  using database = open(join(scratch.path, 'data.sqlite'));
  // Dropping the stale parents table deletes its rows first. The cascade
  // reaches children, and its trigger ends the transaction.
  database.exec(`CREATE TABLE parents (id INTEGER PRIMARY KEY) STRICT;
    CREATE TABLE children (parent INTEGER REFERENCES parents (id) ON DELETE CASCADE) STRICT;
    CREATE TRIGGER children_kept BEFORE DELETE ON children BEGIN SELECT RAISE(ROLLBACK, 'children are kept'); END;
    INSERT INTO parents VALUES (1);
    INSERT INTO children VALUES (1)`);
  const declaration = new SqliteDeclaration(
    ['CREATE TABLE parents (id INTEGER PRIMARY KEY, name TEXT) STRICT'],
    { name: 'test' },
  );

  database.exec('BEGIN IMMEDIATE');
  assert.throws(() => declaration.apply(database, { rows: 'replace' }), {
    message: 'children are kept',
  });

  assert.equal(database.isTransaction, false);
  assert.equal(declaration.drift(database).drift, 'stale');
});

function pragma(database: DatabaseSync, name: string): unknown {
  return database.prepare(`PRAGMA ${name}`).get()?.[name];
}

function rows(database: DatabaseSync, sql: string): Record<string, unknown>[] {
  return database
    .prepare(sql)
    .all()
    .map((row) => ({ ...row }));
}

test('with rows keep, a table with a new column keeps its rows, the new column gets its default, and a dropped column is discarded', async () => {
  await using scratch = await new TemporaryFiles().directory('drift-');
  using database = open(join(scratch.path, 'data.sqlite'));
  database.exec(`CREATE TABLE runs (id INTEGER PRIMARY KEY, name TEXT NOT NULL, note TEXT) STRICT;
    INSERT INTO runs VALUES (1, 'first', 'gone'), (2, 'second', 'gone')`);
  const declaration = new SqliteDeclaration(
    [
      "CREATE TABLE runs (id INTEGER PRIMARY KEY, name TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'done') STRICT",
    ],
    { name: 'test' },
  );

  declaration.apply(database, { rows: 'keep' });

  assert.equal(declaration.drift(database).drift, 'fits');
  assert.deepEqual(rows(database, 'SELECT * FROM runs ORDER BY id'), [
    { id: 1, name: 'first', status: 'done' },
    { id: 2, name: 'second', status: 'done' },
  ]);
  assert.equal(pragma(database, 'legacy_alter_table'), 0);
  assert.equal(pragma(database, 'foreign_keys'), 1);
});

test('with rows keep, a row the new declaration refuses fails apply with the error of SQLite, and the table and its rows stay as they were', async () => {
  await using scratch = await new TemporaryFiles().directory('drift-');
  using database = open(join(scratch.path, 'data.sqlite'));
  database.exec(`CREATE TABLE runs (id INTEGER PRIMARY KEY, status TEXT CHECK (status IN ('a', 'b'))) STRICT;
    CREATE TABLE cases (run INTEGER NOT NULL REFERENCES runs (id) ON DELETE CASCADE) STRICT;
    INSERT INTO runs VALUES (1, 'a'), (2, 'b');
    INSERT INTO cases VALUES (1), (2)`);
  const before = stored(database);
  const declaration = new SqliteDeclaration(
    [
      "CREATE TABLE runs (id INTEGER PRIMARY KEY, status TEXT CHECK (status IN ('a'))) STRICT",
    ],
    { name: 'test' },
  );

  assert.throws(() => declaration.apply(database, { rows: 'keep' }), {
    message: /CHECK constraint failed/,
  });

  assert.deepEqual(stored(database), before);
  assert.equal(count(database, 'runs'), 2);
  assert.equal(count(database, 'cases'), 2);
  assert.equal(pragma(database, 'legacy_alter_table'), 0);
  assert.equal(pragma(database, 'foreign_keys'), 1);
});

test('with rows keep, a table that other tables reference keeps the rows of its children and grandchildren, and its cascade still works', async () => {
  await using scratch = await new TemporaryFiles().directory('drift-');
  using database = open(join(scratch.path, 'data.sqlite'));
  database.exec(`CREATE TABLE runs (id INTEGER PRIMARY KEY) STRICT;
    CREATE TABLE cases (id INTEGER PRIMARY KEY, run INTEGER NOT NULL REFERENCES runs (id) ON DELETE CASCADE) STRICT;
    CREATE TABLE scores (\`case\` INTEGER NOT NULL REFERENCES cases (id) ON DELETE CASCADE, value REAL) STRICT;
    INSERT INTO runs VALUES (1), (2);
    INSERT INTO cases VALUES (10, 1), (20, 2);
    INSERT INTO scores VALUES (10, 0.5), (20, 0.75)`);
  const declaration = new SqliteDeclaration(
    [
      'CREATE TABLE runs (id INTEGER PRIMARY KEY, name TEXT) STRICT',
      'CREATE TABLE cases (id INTEGER PRIMARY KEY, run INTEGER NOT NULL REFERENCES runs (id) ON DELETE CASCADE) STRICT',
      'CREATE TABLE scores (`case` INTEGER NOT NULL REFERENCES cases (id) ON DELETE CASCADE, value REAL) STRICT',
    ],
    { name: 'test' },
  );

  declaration.apply(database, { rows: 'keep' });

  assert.equal(count(database, 'runs'), 2);
  assert.equal(count(database, 'cases'), 2);
  assert.equal(count(database, 'scores'), 2);
  assert.equal(declaration.drift(database).drift, 'fits');
  assert.equal(pragma(database, 'foreign_keys'), 1);
  database.exec('DELETE FROM runs WHERE id = 1');
  assert.deepEqual(rows(database, 'SELECT * FROM scores'), [
    { case: 20, value: 0.75 },
  ]);
});

test("with rows keep, a referenced table inside the caller's transaction fails before any change, because SQLite keeps foreign keys on there", async () => {
  await using scratch = await new TemporaryFiles().directory('drift-');
  using database = open(join(scratch.path, 'data.sqlite'));
  database.exec(`CREATE TABLE runs (id INTEGER PRIMARY KEY) STRICT;
    CREATE TABLE cases (run INTEGER NOT NULL REFERENCES runs (id) ON DELETE CASCADE) STRICT;
    INSERT INTO runs VALUES (1);
    INSERT INTO cases VALUES (1)`);
  const before = stored(database);
  const declaration = new SqliteDeclaration(
    ['CREATE TABLE runs (id INTEGER PRIMARY KEY, name TEXT) STRICT'],
    { name: 'test' },
  );

  database.exec('BEGIN IMMEDIATE');
  try {
    assert.throws(() => declaration.apply(database, { rows: 'keep' }), {
      message:
        'Keeping the rows of a table that other tables reference needs foreign keys off, which SQLite cannot change inside a transaction. Call apply outside a transaction, or turn foreign keys off before it.',
    });
    assert.equal(database.isTransaction, true);
    assert.deepEqual(stored(database), before);
    assert.equal(count(database, 'cases'), 1);
  } finally {
    database.exec('ROLLBACK');
  }
});

test("with rows keep, a table that no table references is rebuilt inside the caller's transaction, with foreign keys on", async () => {
  await using scratch = await new TemporaryFiles().directory('drift-');
  using database = open(join(scratch.path, 'data.sqlite'));
  database.exec(`CREATE TABLE runs (id INTEGER PRIMARY KEY) STRICT;
    CREATE TABLE cases (run INTEGER NOT NULL REFERENCES runs (id)) STRICT;
    INSERT INTO runs VALUES (1);
    INSERT INTO cases VALUES (1)`);
  const declaration = new SqliteDeclaration(
    [
      'CREATE TABLE cases (run INTEGER NOT NULL REFERENCES runs (id), label TEXT) STRICT',
    ],
    { name: 'test' },
  );

  database.exec('PRAGMA legacy_alter_table = ON');
  database.exec('BEGIN IMMEDIATE');
  declaration.apply(database, { rows: 'keep' });
  database.exec('COMMIT');

  assert.equal(declaration.drift(database).drift, 'fits');
  assert.deepEqual(rows(database, 'SELECT * FROM cases'), [
    { run: 1, label: null },
  ]);
  assert.equal(pragma(database, 'legacy_alter_table'), 1);
});

test('with rows keep, kept rows that break a foreign key of the new declaration fail apply, and the table stays as it was', async () => {
  await using scratch = await new TemporaryFiles().directory('drift-');
  using database = open(join(scratch.path, 'data.sqlite'));
  database.exec(`CREATE TABLE runs (id INTEGER PRIMARY KEY) STRICT;
    CREATE TABLE cases (run INTEGER NOT NULL) STRICT;
    INSERT INTO cases VALUES (9)`);
  const before = stored(database);
  const declaration = new SqliteDeclaration(
    [
      'CREATE TABLE runs (id INTEGER PRIMARY KEY) STRICT',
      'CREATE TABLE cases (run INTEGER NOT NULL REFERENCES runs (id)) STRICT',
    ],
    { name: 'test' },
  );

  database.exec('PRAGMA foreign_keys = OFF');
  assert.throws(() => declaration.apply(database, { rows: 'keep' }), {
    message:
      'The kept rows break a foreign key: row 1 of cases refers to a row of runs that does not exist.',
  });

  assert.deepEqual(stored(database), before);
  assert.equal(count(database, 'cases'), 1);
});

void test.each(
  [
    {
      name: 'the parent is stale',
      parent: 'CREATE TABLE runs (name TEXT, at TEXT)',
      index: 'CREATE UNIQUE INDEX runs_name ON runs (name)',
      child: 'CREATE TABLE cases (run TEXT REFERENCES runs (name))',
    },
    {
      name: 'the parent and the index are stale',
      parent: 'CREATE TABLE runs (name TEXT, at TEXT)',
      index: 'CREATE UNIQUE INDEX runs_name ON runs (name COLLATE BINARY)',
      child: 'CREATE TABLE cases (run TEXT REFERENCES runs (name))',
    },
    {
      name: 'the parent and the child are stale',
      parent: 'CREATE TABLE runs (name TEXT, at TEXT)',
      index: 'CREATE UNIQUE INDEX runs_name ON runs (name)',
      child: 'CREATE TABLE cases (run TEXT REFERENCES runs (name), label TEXT)',
    },
  ],
  ({ name, parent, index, child }) =>
    test(`with rows keep, a parent whose key is a UNIQUE index of its own is rebuilt, and it and its child keep their rows: ${name}`, async () => {
      await using scratch = await new TemporaryFiles().directory('drift-');
      using database = open(join(scratch.path, 'data.sqlite'));
      database.exec(`CREATE TABLE runs (name TEXT);
        CREATE UNIQUE INDEX runs_name ON runs (name);
        CREATE TABLE cases (run TEXT REFERENCES runs (name));
        INSERT INTO runs VALUES ('a');
        INSERT INTO cases VALUES ('a')`);
      const declaration = new SqliteDeclaration([parent, index, child], {
        name: 'test',
      });

      declaration.apply(database, { rows: 'keep' });

      assert.equal(declaration.drift(database).drift, 'fits');
      assert.deepEqual(rows(database, 'SELECT name, at FROM runs'), [
        { name: 'a', at: null },
      ]);
      assert.deepEqual(rows(database, 'SELECT run FROM cases'), [{ run: 'a' }]);
      assert.equal(pragma(database, 'foreign_keys'), 1);
      assert.throws(
        () => database.exec("INSERT INTO cases (run) VALUES ('b')"),
        { message: /FOREIGN KEY constraint failed/ },
      );
    }),
);

void test.each(
  [
    {
      name: 'the child refers to a new column that no kept row fills',
      foreignKeys: 1,
      declared: [
        'CREATE TABLE runs (name TEXT, code TEXT)',
        'CREATE UNIQUE INDEX runs_code ON runs (code)',
        'CREATE TABLE cases (run TEXT REFERENCES runs (code))',
        'CREATE TRIGGER cases_added AFTER INSERT ON cases BEGIN SELECT 1; END',
        'CREATE TABLE scores (value REAL)',
      ],
      message:
        'The kept rows break a foreign key: row 1 of cases refers to a row of runs that does not exist.',
    },
    {
      name: 'the parent loses the column that the child refers to',
      foreignKeys: 1,
      declared: [
        'CREATE TABLE runs (code TEXT)',
        'CREATE UNIQUE INDEX runs_code ON runs (code)',
        'CREATE TABLE cases (run TEXT REFERENCES runs (name))',
      ],
      message: 'foreign key mismatch - "cases" referencing "runs"',
    },
    {
      name: 'the declaration no longer names the UNIQUE index of the key',
      foreignKeys: 1,
      declared: [
        'CREATE TABLE runs (name TEXT, at TEXT)',
        'CREATE TABLE cases (run TEXT REFERENCES runs (name))',
      ],
      message: 'foreign key mismatch - "cases" referencing "runs"',
    },
    {
      name: 'foreign keys are off, and a new table refers to a column with no key',
      foreignKeys: 0,
      declared: [
        'CREATE TABLE runs (name TEXT, at TEXT)',
        'CREATE UNIQUE INDEX runs_name ON runs (name)',
        'CREATE TABLE cases (run TEXT REFERENCES runs (name))',
        'CREATE TABLE scores (run TEXT REFERENCES cases (run))',
      ],
      message: 'foreign key mismatch - "scores" referencing "cases"',
    },
  ],
  ({ name, foreignKeys, declared, message }) =>
    test(`with rows keep, a rebuild that breaks a reference fails apply, and the database stays as it was: ${name}`, async () => {
      await using scratch = await new TemporaryFiles().directory('drift-');
      using database = open(join(scratch.path, 'data.sqlite'));
      database.exec(`CREATE TABLE runs (name TEXT);
        CREATE UNIQUE INDEX runs_name ON runs (name);
        CREATE TABLE cases (run TEXT REFERENCES runs (name));
        INSERT INTO runs VALUES ('a');
        INSERT INTO cases VALUES ('a');
        PRAGMA foreign_keys = ${foreignKeys}`);
      const before = stored(database);
      const declaration = new SqliteDeclaration(declared, { name: 'test' });

      assert.throws(() => declaration.apply(database, { rows: 'keep' }), {
        message,
      });

      assert.deepEqual(stored(database), before);
      assert.deepEqual(rows(database, 'SELECT * FROM runs'), [{ name: 'a' }]);
      assert.deepEqual(rows(database, 'SELECT * FROM cases'), [{ run: 'a' }]);
      assert.equal(pragma(database, 'foreign_keys'), foreignKeys);
    }),
);

// Schemas whose stale table gets, in the same apply, the key that it refers to,
// and what SQLite gives for each in a transaction of the caller.
const lateKeys = [
  {
    name: 'the UNIQUE index of the parent is stale',
    refusal: 'foreign key mismatch - "cases" referencing "runs"',
    declared: [
      'CREATE TABLE runs (name TEXT)',
      'CREATE UNIQUE INDEX runs_name ON runs (name COLLATE BINARY)',
      'CREATE TABLE cases (run TEXT REFERENCES runs (name), label TEXT)',
    ],
  },
  {
    name: 'the UNIQUE index is stale, and the declaration names the child first',
    refusal: 'foreign key mismatch - "cases" referencing "runs"',
    declared: [
      'CREATE TABLE cases (run TEXT REFERENCES runs (name), label TEXT)',
      'CREATE TABLE runs (name TEXT)',
      'CREATE UNIQUE INDEX runs_name ON runs (name COLLATE BINARY)',
    ],
  },
  {
    name: 'the UNIQUE index has a new name',
    refusal: 'foreign key mismatch - "cases" referencing "runs"',
    declared: [
      'CREATE TABLE runs (name TEXT)',
      'CREATE UNIQUE INDEX by_name ON runs (name)',
      'CREATE TABLE cases (run TEXT REFERENCES runs (name), label TEXT)',
    ],
  },
  {
    name: 'the parent is a new table',
    refusal: 'no such table: main.labels',
    declared: [
      'CREATE TABLE cases (run TEXT, label TEXT REFERENCES labels (name))',
      'CREATE TABLE labels (name TEXT PRIMARY KEY)',
    ],
  },
  {
    name: 'the parent is a new table with a UNIQUE index of its own',
    refusal: 'no such table: main.labels',
    declared: [
      'CREATE TABLE cases (run TEXT, label TEXT REFERENCES labels (name))',
      'CREATE TABLE labels (name TEXT)',
      'CREATE UNIQUE INDEX labels_name ON labels (name)',
    ],
  },
  {
    name: 'the table refers to itself, by a new UNIQUE index',
    refusal: 'foreign key mismatch - "cases" referencing "cases"',
    declared: [
      'CREATE TABLE cases (run TEXT, label TEXT REFERENCES cases (run))',
      'CREATE UNIQUE INDEX cases_run ON cases (run)',
    ],
  },
  {
    name: 'two stale tables get references to each other',
    refusal:
      /^(?:FOREIGN KEY constraint failed$|The kept rows break a foreign key: row 1 of plans )/,
    declared: [
      'CREATE TABLE plans (id INTEGER PRIMARY KEY, best INTEGER REFERENCES steps (id))',
      'CREATE TABLE steps (id INTEGER PRIMARY KEY, plan INTEGER REFERENCES plans (id) ON DELETE CASCADE)',
    ],
  },
];
const lateKeysStored = `CREATE TABLE runs (name TEXT);
  CREATE UNIQUE INDEX runs_name ON runs (name);
  CREATE TABLE cases (run TEXT REFERENCES runs (name));
  CREATE TABLE plans (id INTEGER PRIMARY KEY, best INTEGER);
  CREATE TABLE steps (id INTEGER PRIMARY KEY, plan INTEGER);
  INSERT INTO runs VALUES ('a');
  INSERT INTO cases VALUES ('a');
  INSERT INTO plans VALUES (1, 2);
  INSERT INTO steps VALUES (2, 1), (3, 1)`;
const lateKeysKept = (database: DatabaseSync) => [
  rows(database, 'SELECT name FROM runs'),
  rows(database, 'SELECT run FROM cases'),
  rows(database, 'SELECT * FROM plans'),
  rows(database, 'SELECT * FROM steps'),
];

void test.each(lateKeys, ({ name, declared }) =>
  test(`with rows keep and foreign keys on, a stale table keeps its rows when the key that it refers to is made in the same apply: ${name}`, async () => {
    await using scratch = await new TemporaryFiles().directory('drift-');
    using database = open(join(scratch.path, 'data.sqlite'));
    database.exec(lateKeysStored);
    const kept = lateKeysKept(database);
    const declaration = new SqliteDeclaration(declared, { name: 'test' });

    declaration.apply(database, { rows: 'keep' });

    assert.equal(declaration.drift(database).drift, 'fits');
    assert.deepEqual(lateKeysKept(database), kept);
    assert.deepEqual(rows(database, 'PRAGMA foreign_key_check'), []);
    assert.equal(pragma(database, 'foreign_keys'), 1);
    assert.equal(pragma(database, 'legacy_alter_table'), 0);
  }),
);

// A row of the caller waits for its parent in a database that apply does not
// change: TEMP, or an attached one.
void test.each(
  lateKeys.flatMap((entry) => [
    { ...entry, schema: 'temp', deferred: 0 },
    { ...entry, schema: 'temp', deferred: 1 },
    { ...entry, schema: 'other', deferred: 0 },
    { ...entry, schema: 'other', deferred: 1 },
  ]),
  ({ name, declared, refusal, schema, deferred }) =>
    test(`with rows keep, foreign keys on and defer_foreign_keys ${deferred}, apply refuses a key of the same apply in a transaction of the caller, a row that waits in ${schema} still waits, and apply fits after COMMIT: ${name}`, async () => {
      await using scratch = await new TemporaryFiles().directory('drift-');
      using database = open(join(scratch.path, 'data.sqlite'));
      database.exec(`${lateKeysStored};
        ATTACH ':memory:' AS other;
        CREATE TABLE ${schema}.owners (id INTEGER PRIMARY KEY);
        CREATE TABLE ${schema}.notes (owner INTEGER REFERENCES owners (id) DEFERRABLE INITIALLY DEFERRED)`);
      const before = stored(database);
      const kept = lateKeysKept(database);
      const declaration = new SqliteDeclaration(declared, { name: 'test' });

      database.exec(`BEGIN IMMEDIATE; PRAGMA defer_foreign_keys = ${deferred};
        INSERT INTO ${schema}.notes VALUES (5)`);
      assert.throws(() => declaration.apply(database, { rows: 'keep' }), {
        message: refusal,
      });

      assert.deepEqual(stored(database), before);
      assert.deepEqual(lateKeysKept(database), kept);
      assert.equal(pragma(database, 'defer_foreign_keys'), deferred);
      assert.throws(() => database.exec('COMMIT'), {
        message: 'FOREIGN KEY constraint failed',
      });
      database.exec(`INSERT INTO ${schema}.owners VALUES (5); COMMIT`);
      declaration.apply(database, { rows: 'keep' });
      assert.equal(declaration.drift(database).drift, 'fits');
      assert.deepEqual(lateKeysKept(database), kept);
      assert.equal(count(database, `${schema}.notes`), 1);
    }),
);

void test.each(lateKeys, ({ name, declared }) =>
  test(`with rows keep, a caller that turned foreign keys off before its transaction gets a key of the same apply in it: ${name}`, async () => {
    await using scratch = await new TemporaryFiles().directory('drift-');
    using database = open(join(scratch.path, 'data.sqlite'));
    database.exec(lateKeysStored);
    const kept = lateKeysKept(database);
    const declaration = new SqliteDeclaration(declared, { name: 'test' });

    database.exec('PRAGMA foreign_keys = OFF; BEGIN IMMEDIATE');
    declaration.apply(database, { rows: 'keep' });
    database.exec('COMMIT');

    assert.equal(declaration.drift(database).drift, 'fits');
    assert.deepEqual(lateKeysKept(database), kept);
    assert.equal(pragma(database, 'foreign_keys'), 0);
  }),
);

test('with rows keep and foreign keys on, a caller gets a reference between two stale tables in its transaction when the declaration names the parent first and its key is in the table', async () => {
  await using scratch = await new TemporaryFiles().directory('drift-');
  using database = open(join(scratch.path, 'data.sqlite'));
  database.exec(lateKeysStored);
  const declaration = new SqliteDeclaration(
    [
      'CREATE TABLE plans (id INTEGER PRIMARY KEY, best INTEGER, at TEXT)',
      'CREATE TABLE steps (id INTEGER PRIMARY KEY, plan INTEGER REFERENCES plans (id))',
    ],
    { name: 'test' },
  );

  database.exec('BEGIN IMMEDIATE');
  declaration.apply(database, { rows: 'keep' });
  database.exec('COMMIT');

  assert.equal(declaration.drift(database).drift, 'fits');
  assert.equal(count(database, 'plans'), 1);
  assert.equal(count(database, 'steps'), 2);
});

test('with rows keep, the refusal of a referenced table comes before the copy, so a declared ON CONFLICT ROLLBACK does not end the transaction of the caller', async () => {
  await using scratch = await new TemporaryFiles().directory('drift-');
  using database = open(join(scratch.path, 'data.sqlite'));
  database.exec(`CREATE TABLE notes (body TEXT);
    CREATE TABLE runs (id INTEGER PRIMARY KEY, name TEXT);
    CREATE TABLE cases (run INTEGER REFERENCES runs (id));
    INSERT INTO runs VALUES (1, NULL)`);
  const declaration = new SqliteDeclaration(
    [
      'CREATE TABLE runs (id INTEGER PRIMARY KEY, name TEXT NOT NULL ON CONFLICT ROLLBACK)',
    ],
    { name: 'test' },
  );

  database.exec("BEGIN IMMEDIATE; INSERT INTO notes VALUES ('kept')");
  assert.throws(() => declaration.apply(database, { rows: 'keep' }), {
    message:
      'Keeping the rows of a table that other tables reference needs foreign keys off, which SQLite cannot change inside a transaction. Call apply outside a transaction, or turn foreign keys off before it.',
  });
  database.exec('COMMIT');

  assert.equal(count(database, 'notes'), 1);
  assert.equal(count(database, 'runs'), 1);
});

test('with rows keep, a copy in a transaction of the caller uses the ON CONFLICT clause of the declared column, and one in a transaction of its own fails', async () => {
  await using scratch = await new TemporaryFiles().directory('drift-');
  using database = open(join(scratch.path, 'data.sqlite'));
  database.exec(`CREATE TABLE runs (at TEXT);
    INSERT INTO runs VALUES (NULL)`);
  const declaration = new SqliteDeclaration(
    ["CREATE TABLE runs (at TEXT NOT NULL ON CONFLICT REPLACE DEFAULT 'now')"],
    { name: 'test' },
  );

  assert.throws(() => declaration.apply(database, { rows: 'keep' }), {
    message: 'NOT NULL constraint failed: runs.at',
  });
  assert.deepEqual(rows(database, 'SELECT * FROM runs'), [{ at: null }]);
  database.exec('BEGIN IMMEDIATE');
  declaration.apply(database, { rows: 'keep' });
  database.exec('COMMIT');

  assert.deepEqual(rows(database, 'SELECT * FROM runs'), [{ at: 'now' }]);
});

test('with rows replace and foreign keys on, apply fails when a row of another table refers to a row of a replaced table', async () => {
  await using scratch = await new TemporaryFiles().directory('drift-');
  using database = open(join(scratch.path, 'data.sqlite'));
  database.exec(`CREATE TABLE runs (id INTEGER PRIMARY KEY);
    CREATE TABLE cases (run INTEGER REFERENCES runs (id));
    INSERT INTO runs VALUES (1);
    INSERT INTO cases VALUES (1)`);
  const declaration = new SqliteDeclaration(
    ['CREATE TABLE runs (id INTEGER PRIMARY KEY, name TEXT)'],
    { name: 'test' },
  );

  assert.throws(() => declaration.apply(database, { rows: 'replace' }), {
    message: 'FOREIGN KEY constraint failed',
  });

  assert.equal(count(database, 'runs'), 1);
  assert.equal(count(database, 'cases'), 1);
});

test('with rows keep and foreign keys on, two stale tables that get references to each other, and one to a third stale table, keep their rows, also when one drops a broken reference', async () => {
  await using scratch = await new TemporaryFiles().directory('drift-');
  using database = open(join(scratch.path, 'data.sqlite'));
  database.exec(`PRAGMA foreign_keys = OFF;
    CREATE TABLE suites (id INTEGER PRIMARY KEY);
    CREATE TABLE runs (id INTEGER PRIMARY KEY, best INTEGER, suite INTEGER);
    CREATE TABLE cases (id INTEGER PRIMARY KEY, run INTEGER, suite INTEGER REFERENCES suites (id));
    INSERT INTO suites VALUES (1);
    INSERT INTO runs VALUES (1, 2, 1);
    INSERT INTO cases VALUES (2, 1, 9), (3, 1, NULL);
    PRAGMA foreign_keys = ON`);
  const declaration = new SqliteDeclaration(
    [
      'CREATE TABLE suites (id INTEGER PRIMARY KEY, at TEXT)',
      'CREATE TABLE runs (id INTEGER PRIMARY KEY, best INTEGER REFERENCES cases (id), suite INTEGER REFERENCES suites (id))',
      'CREATE TABLE cases (id INTEGER PRIMARY KEY, run INTEGER REFERENCES runs (id), suite INTEGER)',
    ],
    { name: 'test' },
  );

  declaration.apply(database, { rows: 'keep' });

  assert.equal(declaration.drift(database).drift, 'fits');
  assert.deepEqual(rows(database, 'SELECT * FROM suites'), [
    { id: 1, at: null },
  ]);
  assert.deepEqual(rows(database, 'SELECT * FROM runs'), [
    { id: 1, best: 2, suite: 1 },
  ]);
  assert.deepEqual(rows(database, 'SELECT * FROM cases'), [
    { id: 2, run: 1, suite: 9 },
    { id: 3, run: 1, suite: null },
  ]);
  assert.deepEqual(rows(database, 'PRAGMA foreign_key_check'), []);
});

void test.each(['CASCADE', 'SET NULL'] as const, (action) =>
  test(`with rows keep and foreign keys on, a stale table that gets a UNIQUE ON CONFLICT REPLACE column with equal values fails the apply, and the table that refers to it ON DELETE ${action} keeps its rows too`, async () => {
    await using scratch = await new TemporaryFiles().directory('drift-');
    using database = open(join(scratch.path, 'data.sqlite'));
    database.exec(`CREATE TABLE runs (id INTEGER PRIMARY KEY, name TEXT, best INTEGER);
      CREATE TABLE cases (id INTEGER PRIMARY KEY, run INTEGER);
      INSERT INTO runs VALUES (1, 'a', NULL), (2, 'a', NULL);
      INSERT INTO cases VALUES (1, 1), (2, 2)`);
    const declaration = new SqliteDeclaration(
      [
        'CREATE TABLE runs (id INTEGER PRIMARY KEY, name TEXT UNIQUE ON CONFLICT REPLACE, best INTEGER REFERENCES cases (id))',
        `CREATE TABLE cases (id INTEGER PRIMARY KEY, run INTEGER REFERENCES runs (id) ON DELETE ${action})`,
      ],
      { name: 'test' },
    );

    assert.throws(() => declaration.apply(database, { rows: 'keep' }), {
      message: 'UNIQUE constraint failed: runs.name',
    });

    assert.deepEqual(rows(database, 'SELECT * FROM runs'), [
      { id: 1, name: 'a', best: null },
      { id: 2, name: 'a', best: null },
    ]);
    assert.deepEqual(rows(database, 'SELECT * FROM cases'), [
      { id: 1, run: 1 },
      { id: 2, run: 2 },
    ]);
  }),
);

void test.each(
  [
    {
      column: 'name TEXT UNIQUE ON CONFLICT REPLACE',
      message: 'UNIQUE constraint failed: runs.name',
    },
    {
      column: 'name TEXT UNIQUE ON CONFLICT IGNORE',
      message: 'UNIQUE constraint failed: runs.name',
    },
    {
      column: 'name TEXT UNIQUE ON CONFLICT ROLLBACK',
      message: 'UNIQUE constraint failed: runs.name',
    },
    {
      column: 'at TEXT NOT NULL ON CONFLICT IGNORE',
      message: 'NOT NULL constraint failed: runs.at',
    },
    {
      column: "at TEXT NOT NULL ON CONFLICT REPLACE DEFAULT 'now'",
      message: 'NOT NULL constraint failed: runs.at',
    },
  ],
  ({ column, message }) =>
    test(`with rows keep, a stored row that does not fit the declared column "${column}" fails the apply, and the rows stay`, async () => {
      await using scratch = await new TemporaryFiles().directory('drift-');
      using database = open(join(scratch.path, 'data.sqlite'));
      database.exec(`CREATE TABLE runs (name TEXT, at TEXT);
        INSERT INTO runs VALUES ('a', NULL), ('a', 'today')`);
      const declaration = new SqliteDeclaration(
        [`CREATE TABLE runs (${column})`],
        { name: 'test' },
      );

      assert.throws(() => declaration.apply(database, { rows: 'keep' }), {
        message,
      });

      assert.deepEqual(rows(database, 'SELECT * FROM runs'), [
        { name: 'a', at: null },
        { name: 'a', at: 'today' },
      ]);
    }),
);

void test.each(
  [
    { name: 'a new view', before: '' },
    { name: 'a stale view', before: 'CREATE VIEW live AS SELECT 1 AS body' },
  ],
  ({ name, before }) =>
    test(`with rows keep, a stale table is rebuilt with its rows beside a new virtual table that reads the columns of ${name} when it is made`, async () => {
      await using scratch = await new TemporaryFiles().directory('drift-');
      using database = open(join(scratch.path, 'data.sqlite'));
      database.exec(`CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT);
        INSERT INTO notes VALUES (1, 'red fox'), (2, 'blue fox');
        ${before}`);
      const declaration = new SqliteDeclaration(
        [
          'CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT, at TEXT)',
          'CREATE VIEW live AS SELECT id AS rowid, body FROM notes',
          'CREATE VIRTUAL TABLE search USING fts4(content="live")',
        ],
        { name: 'test' },
      );

      declaration.apply(database, { rows: 'keep' });

      assert.equal(declaration.drift(database).drift, 'fits');
      assert.equal(count(database, 'notes'), 2);
      database.exec(
        'INSERT INTO search (docid, body) SELECT id, body FROM notes',
      );
      assert.deepEqual(
        rows(database, "SELECT docid FROM search WHERE search MATCH 'blue'"),
        [{ docid: 2 }],
      );
    }),
);

test('with rows keep and foreign keys on, a new table that refers to a stale table keeps the reference to its name', async () => {
  await using scratch = await new TemporaryFiles().directory('drift-');
  using database = open(join(scratch.path, 'data.sqlite'));
  database.exec(`CREATE TABLE runs (id INTEGER PRIMARY KEY);
    INSERT INTO runs VALUES (1)`);
  const declaration = new SqliteDeclaration(
    [
      'CREATE TABLE cases (run INTEGER REFERENCES runs (id))',
      'CREATE TABLE runs (id INTEGER PRIMARY KEY, at TEXT)',
    ],
    { name: 'test' },
  );

  declaration.apply(database, { rows: 'keep' });

  assert.equal(declaration.drift(database).drift, 'fits');
  database.exec('INSERT INTO cases VALUES (1)');
  assert.equal(count(database, 'runs'), 1);
});

void test.each(
  [
    {
      name: 'the new index has another collation, so it is no key',
      index: 'CREATE UNIQUE INDEX runs_name ON runs (name COLLATE NOCASE)',
      kept: 'a',
      message: 'foreign key mismatch - "cases" referencing "runs"',
    },
    {
      name: 'a kept row refers to no row',
      index: 'CREATE UNIQUE INDEX runs_name ON runs (name COLLATE BINARY)',
      kept: 'gone',
      message:
        'The kept rows break a foreign key: row 1 of cases refers to a row of runs that does not exist.',
    },
  ],
  ({ name, index, kept, message }) =>
    test(`with rows keep and foreign keys on, apply refuses a stale child of a stale UNIQUE index, and changes nothing: ${name}`, async () => {
      await using scratch = await new TemporaryFiles().directory('drift-');
      using database = open(join(scratch.path, 'data.sqlite'));
      new SqliteDeclaration(
        [
          'CREATE TABLE runs (name TEXT)',
          'CREATE UNIQUE INDEX runs_name ON runs (name)',
          'CREATE TABLE cases (run TEXT REFERENCES runs (name))',
        ],
        { name: 'test' },
      ).apply(database, { rows: 'keep' });
      database.exec(`PRAGMA foreign_keys = OFF;
        INSERT INTO runs VALUES ('a');
        INSERT INTO cases VALUES ('${kept}');
        PRAGMA foreign_keys = ON`);
      const before = stored(database);
      const claimed = ledger(database);
      const declaration = new SqliteDeclaration(
        [
          'CREATE TABLE runs (name TEXT)',
          index,
          'CREATE TABLE cases (run TEXT REFERENCES runs (name), label TEXT)',
        ],
        { name: 'test' },
      );

      assert.throws(() => declaration.apply(database, { rows: 'keep' }), {
        message,
      });

      assert.deepEqual(stored(database), before);
      assert.deepEqual(ledger(database), claimed);
      assert.deepEqual(rows(database, 'SELECT * FROM runs'), [{ name: 'a' }]);
      assert.deepEqual(rows(database, 'SELECT * FROM cases'), [{ run: kept }]);
      assert.equal(pragma(database, 'foreign_keys'), 1);
      assert.equal(pragma(database, 'legacy_alter_table'), 0);
    }),
);

// Each change leaves a table with a write that SQLite does not compile with
// foreign keys on. use is a write to that table.
void test.each(
  [
    {
      name: 'the declaration drops the UNIQUE index that a table with a trigger refers to, and no table is stale',
      made: `CREATE TABLE runs (name TEXT);
        CREATE UNIQUE INDEX runs_name ON runs (name);
        CREATE TABLE cases (run TEXT REFERENCES runs (name));
        CREATE TRIGGER cases_added AFTER INSERT ON cases BEGIN SELECT 1; END;
        INSERT INTO runs VALUES ('a')`,
      declared: ['CREATE TABLE runs (name TEXT)'],
      use: 'INSERT INTO cases VALUES (NULL)',
      message: 'foreign key mismatch - "cases" referencing "runs"',
    },
    {
      name: 'a stale table gets a reference to a table that nobody makes',
      made: 'CREATE TABLE cases (run TEXT)',
      declared: [
        'CREATE TABLE cases (run TEXT, label TEXT REFERENCES lables (name))',
      ],
      use: 'INSERT INTO cases VALUES (NULL)',
      message: 'no such table: main.lables',
    },
    ...[
      'INSERT INTO notes (label) VALUES (NULL)',
      'UPDATE notes SET label = NULL',
      'DELETE FROM notes',
    ].map((write) => ({
      name: `a new trigger of a stale table does "${write}", and that table refers to a table that nobody makes`,
      made: 'CREATE TABLE cases (run TEXT)',
      declared: [
        'CREATE TABLE cases (run TEXT, at TEXT)',
        'CREATE TABLE notes (label TEXT REFERENCES lables (name))',
        `CREATE TRIGGER cases_added AFTER INSERT ON cases BEGIN ${write}; END`,
      ],
      use: 'INSERT INTO cases VALUES (NULL)',
      message: 'no such table: main.lables',
    })),
    {
      name: 'a stale trigger gets such a write, and only another table is stale',
      made: `CREATE TABLE cases (run TEXT);
        CREATE TRIGGER cases_added AFTER INSERT ON cases BEGIN SELECT 1; END;
        CREATE TABLE runs (name TEXT)`,
      declared: [
        'CREATE TABLE cases (run TEXT)',
        'CREATE TABLE runs (name TEXT, at TEXT)',
        'CREATE TABLE notes (label TEXT REFERENCES lables (name))',
        'CREATE TRIGGER cases_added AFTER INSERT ON cases BEGIN DELETE FROM notes; END',
      ],
      use: 'INSERT INTO cases VALUES (NULL)',
      message: 'no such table: main.lables',
    },
    ...['ON DELETE CASCADE', 'ON UPDATE CASCADE', 'ON DELETE SET NULL'].map(
      (action) => ({
        name: `a new table refers to the stale table ${action} and to a table that nobody makes`,
        made: 'CREATE TABLE plans (id INTEGER PRIMARY KEY); INSERT INTO plans VALUES (1), (2)',
        declared: [
          'CREATE TABLE plans (id INTEGER PRIMARY KEY, title TEXT REFERENCES titles (name))',
          'CREATE TABLE titles (name TEXT PRIMARY KEY)',
          `CREATE TABLE steps (plan INTEGER REFERENCES plans (id) ${action}, label TEXT REFERENCES lables (name))`,
        ],
        use: 'DELETE FROM plans',
        message: 'no such table: main.lables',
      }),
    ),
    {
      name: 'a new table refers to the stale table ON DELETE CASCADE and to a table that nobody makes, and no key is late',
      made: 'CREATE TABLE plans (id INTEGER PRIMARY KEY); INSERT INTO plans VALUES (1), (2)',
      declared: [
        'CREATE TABLE plans (id INTEGER PRIMARY KEY, title TEXT)',
        'CREATE TABLE steps (plan INTEGER REFERENCES plans (id) ON DELETE CASCADE, label TEXT REFERENCES lables (name))',
      ],
      use: 'DELETE FROM plans',
      message: 'no such table: main.lables',
    },
    {
      name: 'the same for a table with a trigger, and only another table is stale',
      made: `CREATE TABLE plans (id INTEGER PRIMARY KEY); INSERT INTO plans VALUES (1), (2);
        CREATE TRIGGER plans_added AFTER INSERT ON plans BEGIN SELECT 1; END;
        CREATE TABLE runs (name TEXT)`,
      declared: [
        'CREATE TABLE runs (name TEXT, at TEXT)',
        'CREATE TABLE steps (plan INTEGER REFERENCES plans (id) ON DELETE CASCADE, label TEXT REFERENCES lables (name))',
      ],
      use: 'DELETE FROM plans',
      message: 'no such table: main.lables',
    },
    {
      name: 'a new trigger of the stale table deletes from the parent of such a table',
      made: `CREATE TABLE plans (id INTEGER PRIMARY KEY); INSERT INTO plans VALUES (1), (2);
        CREATE TABLE steps (plan INTEGER REFERENCES plans (id) ON DELETE CASCADE, label TEXT REFERENCES lables (name));
        CREATE TABLE runs (name TEXT)`,
      declared: [
        'CREATE TABLE runs (name TEXT, at TEXT)',
        'CREATE TRIGGER runs_added AFTER INSERT ON runs BEGIN DELETE FROM plans; END',
      ],
      use: "INSERT INTO runs (name) VALUES ('a')",
      message: 'no such table: main.lables',
    },
    {
      name: 'the action of a foreign key fires a new trigger that names a column that is not there',
      made: `CREATE TABLE plans (id INTEGER PRIMARY KEY); INSERT INTO plans VALUES (1), (2);
        CREATE TRIGGER plans_added AFTER INSERT ON plans BEGIN SELECT 1; END;
        CREATE TABLE steps (plan INTEGER REFERENCES plans (id) ON DELETE CASCADE);
        CREATE TABLE runs (name TEXT)`,
      declared: [
        'CREATE TABLE runs (name TEXT, at TEXT)',
        'CREATE TABLE steps (plan INTEGER REFERENCES plans (id) ON DELETE CASCADE)',
        'CREATE TRIGGER steps_gone AFTER DELETE ON steps BEGIN INSERT INTO runs (gone) VALUES (1); END',
      ],
      use: 'DELETE FROM plans',
      message: 'table runs has no column named gone',
    },
    {
      name: 'the key of the stale table is made in the same apply, beside a table whose parent was missing before',
      made: `CREATE TABLE cases (run TEXT);
        CREATE TABLE notes (label TEXT REFERENCES lables (name))`,
      declared: [
        'CREATE TABLE cases (run TEXT, label TEXT REFERENCES labels (name))',
        'CREATE TABLE labels (name TEXT PRIMARY KEY)',
      ],
      use: "INSERT INTO cases VALUES ('a')",
      message: 'no such table: main.lables',
    },
  ],
  ({ name, made, declared, use, message }) =>
    test(`with rows keep and foreign keys on, apply refuses a change after which SQLite does not compile a write to a table, and the table stays usable: ${name}`, async () => {
      await using scratch = await new TemporaryFiles().directory('drift-');
      using database = open(join(scratch.path, 'data.sqlite'));
      database.exec(made);
      const before = stored(database);
      const declaration = new SqliteDeclaration(declared, { name: 'test' });

      assert.throws(() => declaration.apply(database, { rows: 'keep' }), {
        message,
      });

      assert.deepEqual(stored(database), before);
      assert.equal(pragma(database, 'foreign_keys'), 1);
      database.exec(use);
    }),
);

// Each change leaves a DELETE that only the connection of the host cannot
// compile, behind a foreign key action: a dev database with the defaults of
// SQLite and the function takes it.
void test.each(
  [
    {
      name: 'the trigger calls a function that only the dev database has',
      prepare: () => undefined,
      declared: [
        'CREATE TABLE plans (id INTEGER PRIMARY KEY, title TEXT)',
        'CREATE TABLE steps (plan INTEGER REFERENCES plans (id) ON DELETE CASCADE)',
        'CREATE TRIGGER steps_gone AFTER DELETE ON steps BEGIN SELECT host(); END',
      ],
      message: 'no such function: host',
    },
    {
      name: 'the trigger calls a function, and the connection has trusted_schema off',
      prepare: (database: DatabaseSync) => {
        database.function('host', () => 1);
        database.exec('PRAGMA trusted_schema = OFF');
      },
      declared: [
        'CREATE TABLE plans (id INTEGER PRIMARY KEY, title TEXT)',
        'CREATE TABLE steps (plan INTEGER REFERENCES plans (id) ON DELETE CASCADE)',
        'CREATE TRIGGER steps_gone AFTER DELETE ON steps BEGIN SELECT host(); END',
      ],
      message: 'unsafe use of host()',
    },
    {
      name: 'the trigger calls a function that the connection has with directOnly',
      prepare: (database: DatabaseSync) => {
        database.function('host', { directOnly: true }, () => 1);
      },
      declared: [
        'CREATE TABLE plans (id INTEGER PRIMARY KEY, title TEXT)',
        'CREATE TABLE steps (plan INTEGER REFERENCES plans (id) ON DELETE CASCADE)',
        'CREATE TRIGGER steps_gone AFTER DELETE ON steps BEGIN SELECT host(); END',
      ],
      message: 'unsafe use of host()',
    },
    {
      name: 'ON DELETE SET DEFAULT uses a DEFAULT with a function that only the dev database has',
      prepare: () => undefined,
      declared: [
        'CREATE TABLE plans (id INTEGER PRIMARY KEY, title TEXT)',
        'CREATE TABLE steps (plan INTEGER DEFAULT (host()) REFERENCES plans (id) ON DELETE SET DEFAULT)',
      ],
      message: 'unknown function: host()',
    },
    {
      name: 'ON DELETE SET DEFAULT uses a DEFAULT with a function, and the connection has trusted_schema off',
      prepare: (database: DatabaseSync) => {
        database.function('host', () => 1);
        database.exec('PRAGMA trusted_schema = OFF');
      },
      declared: [
        'CREATE TABLE plans (id INTEGER PRIMARY KEY, title TEXT)',
        'CREATE TABLE steps (plan INTEGER DEFAULT (host()) REFERENCES plans (id) ON DELETE SET DEFAULT)',
      ],
      message: 'unsafe use of host()',
    },
    {
      name: 'a TEMP trigger that only ON DELETE CASCADE between TEMP tables fires writes a dropped column',
      prepare: (database: DatabaseSync) => {
        database.exec(`CREATE TABLE log (id INTEGER PRIMARY KEY, note TEXT);
          CREATE TRIGGER plans_gone AFTER DELETE ON plans BEGIN SELECT 1; END;
          CREATE TEMP TABLE open_plans (id INTEGER PRIMARY KEY);
          CREATE TEMP TABLE open_steps (plan INTEGER REFERENCES open_plans (id) ON DELETE CASCADE);
          CREATE TEMP TRIGGER plans_closed AFTER DELETE ON main.plans BEGIN DELETE FROM open_plans; END;
          CREATE TEMP TRIGGER steps_closed AFTER DELETE ON open_steps BEGIN INSERT INTO log (note) VALUES (old.plan); END`);
      },
      declared: ['CREATE TABLE log (id INTEGER PRIMARY KEY)'],
      message: 'table log has no column named note',
    },
    {
      name: 'a TEMP trigger that only ON DELETE SET NULL between TEMP tables fires writes a dropped column',
      prepare: (database: DatabaseSync) => {
        database.exec(`CREATE TABLE log (id INTEGER PRIMARY KEY, note TEXT);
          CREATE TRIGGER plans_gone AFTER DELETE ON plans BEGIN SELECT 1; END;
          CREATE TEMP TABLE open_plans (id INTEGER PRIMARY KEY);
          CREATE TEMP TABLE open_steps (plan INTEGER REFERENCES open_plans (id) ON DELETE SET NULL);
          CREATE TEMP TRIGGER plans_closed AFTER DELETE ON main.plans BEGIN DELETE FROM open_plans; END;
          CREATE TEMP TRIGGER steps_closed AFTER UPDATE ON open_steps BEGIN INSERT INTO log (note) VALUES (old.plan); END`);
      },
      declared: ['CREATE TABLE log (id INTEGER PRIMARY KEY)'],
      message: 'table log has no column named note',
    },
    {
      name: 'a chain of ON DELETE CASCADE is deeper than the triggerDepth limit of the connection',
      prepare: (database: DatabaseSync) => {
        database.limits.triggerDepth = 3;
      },
      declared: [
        'CREATE TABLE plans (id INTEGER PRIMARY KEY, title TEXT)',
        'CREATE TABLE steps (id INTEGER PRIMARY KEY REFERENCES plans (id) ON DELETE CASCADE)',
        'CREATE TABLE tasks (id INTEGER PRIMARY KEY REFERENCES steps (id) ON DELETE CASCADE)',
        'CREATE TABLE notes (id INTEGER PRIMARY KEY REFERENCES tasks (id) ON DELETE CASCADE)',
        'CREATE TABLE marks (id INTEGER PRIMARY KEY REFERENCES notes (id) ON DELETE CASCADE)',
      ],
      message: 'triggers nested too deep',
    },
  ],
  ({ name, prepare, declared, message }) =>
    test(`with rows keep and foreign keys on, apply refuses a change after which the connection does not compile a DELETE with its foreign key action, and the table stays usable: ${name}`, async () => {
      await using scratch = await new TemporaryFiles().directory('drift-');
      using database = open(join(scratch.path, 'data.sqlite'));
      database.exec(`CREATE TABLE plans (id INTEGER PRIMARY KEY);
        INSERT INTO plans VALUES (1), (2)`);
      prepare(database);
      const before = stored(database);
      const declaration = new SqliteDeclaration(declared, {
        name: 'test',
        devDatabase: () => {
          const dev = open(':memory:');
          dev.function('host', () => 1);
          return dev;
        },
      });

      assert.throws(() => declaration.apply(database, { rows: 'keep' }), {
        message,
      });

      assert.deepEqual(stored(database), before);
      assert.equal(pragma(database, 'foreign_keys'), 1);
      database.exec('DELETE FROM plans WHERE id = 1');
      assert.equal(count(database, 'plans'), 1);
    }),
);

// SQLite refuses each write to a shadow table of the TEMP index.
test('with rows keep and foreign keys on, a stale table whose key the same apply makes keeps its rows when the connection has a TEMP full-text index', async () => {
  await using scratch = await new TemporaryFiles().directory('drift-');
  using database = open(join(scratch.path, 'data.sqlite'));
  database.exec(`CREATE TABLE cases (id INTEGER PRIMARY KEY, label TEXT);
    CREATE VIRTUAL TABLE temp.found USING fts5(label);
    INSERT INTO cases VALUES (1, NULL)`);
  const declaration = new SqliteDeclaration(
    [
      'CREATE TABLE cases (id INTEGER PRIMARY KEY, label TEXT REFERENCES labels (name))',
      'CREATE TABLE labels (name TEXT PRIMARY KEY)',
    ],
    { name: 'test' },
  );

  declaration.apply(database, { rows: 'keep' });

  assert.equal(declaration.drift(database).drift, 'fits');
  assert.deepEqual(rows(database, 'SELECT * FROM cases'), [
    { id: 1, label: null },
  ]);
});

test('with rows keep and foreign keys on, apply refuses a change that drops a column which a TEMP trigger writes, when only ON DELETE CASCADE fires that trigger, and the table stays usable', async () => {
  await using scratch = await new TemporaryFiles().directory('drift-');
  using database = open(join(scratch.path, 'data.sqlite'));
  database.exec(`CREATE TABLE plans (id INTEGER PRIMARY KEY);
    CREATE TABLE steps (plan INTEGER REFERENCES plans (id) ON DELETE CASCADE);
    CREATE TABLE log (id INTEGER PRIMARY KEY, note TEXT);
    CREATE TRIGGER plans_gone AFTER DELETE ON plans BEGIN SELECT 1; END;
    CREATE TEMP TRIGGER steps_gone AFTER DELETE ON main.steps BEGIN INSERT INTO log (note) VALUES (old.plan); END;
    INSERT INTO plans VALUES (1), (2);
    INSERT INTO steps VALUES (1)`);
  const before = stored(database);
  const declaration = new SqliteDeclaration(
    ['CREATE TABLE log (id INTEGER PRIMARY KEY)'],
    { name: 'test' },
  );

  assert.throws(() => declaration.apply(database, { rows: 'keep' }), {
    message: 'table log has no column named note',
  });

  assert.deepEqual(stored(database), before);
  assert.equal(pragma(database, 'foreign_keys'), 1);
  database.exec('DELETE FROM plans WHERE id = 1');
  assert.deepEqual(rows(database, 'SELECT note FROM log'), [{ note: '1' }]);
});

// The drop of an old table runs the action of the other one, so SQLite refuses
// the first try with a constraint that is not SQLITE_CONSTRAINT_FOREIGNKEY.
void test.each(
  [
    'INTEGER REFERENCES target (id) ON DELETE RESTRICT',
    'INTEGER NOT NULL REFERENCES target (id) ON DELETE SET NULL',
  ],
  (column) =>
    test(`with rows keep and foreign keys on, two stale tables that get references to each other keep their rows: ${column}`, async () => {
      await using scratch = await new TemporaryFiles().directory('drift-');
      using database = open(join(scratch.path, 'data.sqlite'));
      database.exec(`CREATE TABLE runs (id INTEGER PRIMARY KEY, other INTEGER);
        CREATE TABLE cases (id INTEGER PRIMARY KEY, other INTEGER);
        INSERT INTO runs VALUES (1, 1);
        INSERT INTO cases VALUES (1, 1)`);
      const declaration = new SqliteDeclaration(
        [
          `CREATE TABLE runs (id INTEGER PRIMARY KEY, other ${column.replace('target', 'cases')})`,
          `CREATE TABLE cases (id INTEGER PRIMARY KEY, other ${column.replace('target', 'runs')})`,
        ],
        { name: 'test' },
      );

      declaration.apply(database, { rows: 'keep' });

      assert.equal(declaration.drift(database).drift, 'fits');
      assert.deepEqual(rows(database, 'SELECT * FROM runs'), [
        { id: 1, other: 1 },
      ]);
      assert.deepEqual(rows(database, 'SELECT * FROM cases'), [
        { id: 1, other: 1 },
      ]);
    }),
);

void test.each(
  [
    {
      name: 'a trigger only reads that table',
      trigger:
        'CREATE TRIGGER cases_added AFTER INSERT ON cases BEGIN SELECT * FROM notes; END',
    },
    {
      name: 'a trigger updates a column of it that is no key',
      trigger:
        "CREATE TRIGGER cases_added AFTER INSERT ON cases BEGIN UPDATE notes SET body = 'b'; END",
    },
    {
      name: 'that table has a trigger of its own',
      trigger:
        'CREATE TRIGGER notes_added AFTER INSERT ON notes BEGIN SELECT 1; END',
    },
  ],
  ({ name, trigger }) =>
    test(`with rows keep and foreign keys on, a stale table is rebuilt beside a table whose parent was missing before: ${name}`, async () => {
      await using scratch = await new TemporaryFiles().directory('drift-');
      using database = open(join(scratch.path, 'data.sqlite'));
      database.exec(`CREATE TABLE cases (run TEXT);
        CREATE TABLE notes (label TEXT REFERENCES lables (name), body TEXT);
        ${trigger};
        INSERT INTO cases VALUES ('a')`);
      const declaration = new SqliteDeclaration(
        [
          'CREATE TABLE cases (run TEXT, at TEXT)',
          'CREATE TABLE notes (label TEXT REFERENCES lables (name), body TEXT)',
          trigger,
        ],
        { name: 'test' },
      );

      declaration.apply(database, { rows: 'keep' });

      assert.equal(declaration.drift(database).drift, 'fits');
      database.exec("INSERT INTO cases VALUES ('b', NULL)");
      assert.equal(count(database, 'cases'), 2);
    }),
);

test('with rows keep, a copy that ends the transaction of the caller by ON CONFLICT ROLLBACK fails the apply, and apply does not begin a transaction of its own', async () => {
  await using scratch = await new TemporaryFiles().directory('drift-');
  using database = open(join(scratch.path, 'data.sqlite'));
  database.exec(`CREATE TABLE runs (name TEXT);
    INSERT INTO runs VALUES ('a')`);
  const before = stored(database);
  const declaration = new SqliteDeclaration(
    ['CREATE TABLE runs (name TEXT UNIQUE ON CONFLICT ROLLBACK)'],
    { name: 'test' },
  );

  database.exec("BEGIN IMMEDIATE; INSERT INTO runs VALUES ('a')");
  assert.throws(() => declaration.apply(database, { rows: 'keep' }), {
    message: 'UNIQUE constraint failed: runs.name',
  });

  assert.deepEqual(stored(database), before);
  assert.equal(count(database, 'runs'), 1);
});

void test.each([['a', 'b'] as const, ['b', 'a'] as const], (order) =>
  test(`with rows keep and foreign keys on, two declarations whose stale table refers to a new table of the other apply one after the other: ${order.join(' then ')}`, async () => {
    await using scratch = await new TemporaryFiles().directory('drift-');
    using database = open(join(scratch.path, 'data.sqlite'));
    database.exec(`CREATE TABLE a (id INTEGER PRIMARY KEY);
      CREATE TABLE b (id INTEGER PRIMARY KEY);
      CREATE TABLE of_a (a INTEGER REFERENCES a (id));
      CREATE TABLE of_b (b INTEGER REFERENCES b (id));
      INSERT INTO a VALUES (1);
      INSERT INTO b VALUES (1)`);
    const declarations = {
      a: new SqliteDeclaration(
        [
          'CREATE TABLE a (id INTEGER PRIMARY KEY, other INTEGER REFERENCES new_b (id))',
          'CREATE TABLE new_a (id INTEGER PRIMARY KEY)',
        ],
        { name: 'a' },
      ),
      b: new SqliteDeclaration(
        [
          'CREATE TABLE b (id INTEGER PRIMARY KEY, other INTEGER REFERENCES new_a (id))',
          'CREATE TABLE new_b (id INTEGER PRIMARY KEY)',
        ],
        { name: 'b' },
      ),
    };

    for (const name of order)
      declarations[name].apply(database, { rows: 'keep' });

    assert.equal(declarations.a.drift(database).drift, 'fits');
    assert.equal(declarations.b.drift(database).drift, 'fits');
    database.exec(
      'INSERT INTO a VALUES (2, NULL); INSERT INTO b VALUES (2, NULL)',
    );
    assert.equal(count(database, 'a'), 2);
    assert.equal(count(database, 'b'), 2);
  }),
);

test('with rows keep and foreign keys on, a stale table gets a key of the same apply beside a full-text index that a trigger fills, a view, a virtual table that reads it, and an AUTOINCREMENT table', async () => {
  await using scratch = await new TemporaryFiles().directory('drift-');
  using database = open(join(scratch.path, 'data.sqlite'));
  database.exec(`CREATE VIRTUAL TABLE search USING fts5(body);
    CREATE TABLE notes (id INTEGER PRIMARY KEY AUTOINCREMENT, body TEXT);
    CREATE TRIGGER notes_gone AFTER DELETE ON notes BEGIN INSERT INTO search (search, rowid, body) VALUES ('delete', old.id, old.body); END;
    CREATE VIEW live AS SELECT id AS rowid, body FROM notes;
    CREATE VIRTUAL TABLE reads USING fts4(content="live");
    CREATE TABLE cases (run TEXT);
    INSERT INTO notes (body) VALUES ('red fox');
    INSERT INTO cases VALUES ('a')`);
  const declaration = new SqliteDeclaration(
    [
      'CREATE TABLE cases (run TEXT, label TEXT REFERENCES labels (name))',
      'CREATE TABLE labels (name TEXT PRIMARY KEY)',
    ],
    { name: 'test' },
  );

  declaration.apply(database, { rows: 'keep' });

  assert.equal(declaration.drift(database).drift, 'fits');
  assert.deepEqual(rows(database, 'SELECT * FROM cases'), [
    { run: 'a', label: null },
  ]);
});

test('with rows keep and foreign keys on, a key of the same apply needs a dev database that can make each object of the database, and apply says so', async () => {
  await using scratch = await new TemporaryFiles().directory('drift-');
  using database = open(join(scratch.path, 'data.sqlite'));
  database.function('host', { deterministic: true }, () => 'here');
  database.exec(`CREATE TABLE notes (body TEXT);
    CREATE INDEX notes_host ON notes (host());
    CREATE TABLE cases (run TEXT);
    INSERT INTO cases VALUES ('a')`);
  const before = stored(database);
  const statements = [
    'CREATE TABLE cases (run TEXT, label TEXT REFERENCES labels (name))',
    'CREATE TABLE labels (name TEXT PRIMARY KEY)',
  ];
  const opened: DatabaseSync[] = [];
  const complete = new SqliteDeclaration(statements, {
    name: 'test',
    devDatabase: () => {
      const dev = open(':memory:');
      dev.function('host', { deterministic: true }, () => 'dev');
      opened.push(dev);
      return dev;
    },
  });

  assert.throws(
    () =>
      new SqliteDeclaration(statements, { name: 'test' }).apply(database, {
        rows: 'keep',
      }),
    (error: unknown) => {
      assert.ok(Error.isError(error));
      assert.equal(
        error.message,
        'The dev database cannot make notes_host, so apply cannot try its writes with foreign keys on. Give a devDatabase that has the modules, functions and collations of the database. The first try failed with: no such table: main.labels',
      );
      assert.ok(Error.isError(error.cause));
      assert.equal(error.cause.message, 'no such function: host');
      return true;
    },
  );
  assert.deepEqual(stored(database), before);
  assert.equal(pragma(database, 'foreign_keys'), 1);
  complete.apply(database, { rows: 'keep' });

  assert.equal(complete.drift(database).drift, 'fits');
  assert.equal(count(database, 'cases'), 1);
  assert.deepEqual(
    opened.map((dev) => dev.isOpen),
    [false, false],
  );
});

test('with rows keep, a stale index is replaced when no table is stale, also when a stored row already breaks a foreign key', async () => {
  await using scratch = await new TemporaryFiles().directory('drift-');
  using database = open(join(scratch.path, 'data.sqlite'));
  database.exec(`PRAGMA foreign_keys = OFF;
    CREATE TABLE runs (id INTEGER PRIMARY KEY);
    CREATE TABLE cases (run INTEGER REFERENCES runs (id));
    CREATE INDEX cases_run ON cases (run);
    INSERT INTO cases VALUES (9)`);
  const declaration = new SqliteDeclaration(
    [
      'CREATE TABLE cases (run INTEGER REFERENCES runs (id))',
      'CREATE INDEX cases_run ON cases (run DESC)',
    ],
    { name: 'test' },
  );

  declaration.apply(database, { rows: 'keep' });

  assert.equal(declaration.drift(database).drift, 'fits');
  assert.deepEqual(rows(database, 'SELECT * FROM cases'), [{ run: 9 }]);
});

void test.each(
  [
    {
      name: 'a view and its INSTEAD OF trigger',
      older: [
        'CREATE VIEW named AS SELECT 1 AS id',
        'CREATE TRIGGER named_added INSTEAD OF INSERT ON named BEGIN SELECT 1; END',
      ],
      newer: [
        'CREATE VIEW named AS SELECT 2 AS id',
        'CREATE TRIGGER named_added INSTEAD OF INSERT ON named BEGIN SELECT 2; END',
      ],
    },
    {
      name: 'a view that becomes a table, and its trigger',
      older: [
        'CREATE VIEW named AS SELECT 1 AS id',
        'CREATE TRIGGER named_added INSTEAD OF INSERT ON named BEGIN SELECT 1; END',
      ],
      newer: [
        'CREATE TABLE named (id INTEGER)',
        'CREATE TRIGGER named_added AFTER INSERT ON named BEGIN SELECT 1; END',
      ],
    },
    {
      name: 'a table that becomes a view, and its index, which moves to another table',
      older: [
        'CREATE TABLE named (id INTEGER)',
        'CREATE INDEX by_id ON named (id)',
      ],
      newer: [
        'CREATE VIEW named AS SELECT 1 AS id',
        'CREATE TABLE names (id INTEGER)',
        'CREATE INDEX by_id ON names (id)',
      ],
    },
  ],
  ({ name, older, newer }) =>
    test(`with rows keep, a stale object that SQLite drops with another stale object is made again: ${name}`, async () => {
      await using scratch = await new TemporaryFiles().directory('drift-');
      using database = open(join(scratch.path, 'data.sqlite'));
      database.exec(`CREATE TABLE runs (id INTEGER);
        INSERT INTO runs VALUES (1);
        ${older.join(';')}`);
      const declaration = new SqliteDeclaration(
        ['CREATE TABLE runs (id INTEGER)', ...newer],
        { name: 'test' },
      );

      declaration.apply(database, { rows: 'keep' });

      assert.equal(declaration.drift(database).drift, 'fits');
      assert.deepEqual(rows(database, 'SELECT * FROM runs'), [{ id: 1 }]);
    }),
);

void test.each(
  [
    {
      name: 'a table that the database stores after it, and the trigger is stale',
      older: [
        'CREATE TRIGGER named AFTER INSERT ON runs BEGIN SELECT 1; END',
        'CREATE TABLE named (id INTEGER)',
        'INSERT INTO named VALUES (1), (2)',
      ],
      newer: [
        'CREATE TABLE named (id INTEGER)',
        'CREATE TRIGGER named AFTER INSERT ON runs BEGIN SELECT 2; END',
      ],
      read: 'SELECT id FROM named',
      expected: [{ id: 1 }, { id: 2 }],
    },
    {
      name: 'a table that the database stores before it, and the trigger is stale',
      older: [
        'CREATE TABLE named (id INTEGER)',
        'CREATE TRIGGER named AFTER INSERT ON runs BEGIN SELECT 1; END',
        'INSERT INTO named VALUES (1), (2)',
      ],
      newer: [
        'CREATE TABLE named (id INTEGER)',
        'CREATE TRIGGER named AFTER INSERT ON runs BEGIN SELECT 2; END',
      ],
      read: 'SELECT id FROM named',
      expected: [{ id: 1 }, { id: 2 }],
    },
    {
      name: 'a table that the database stores before it, and no object is stale',
      older: [
        'CREATE TABLE named (id INTEGER)',
        'CREATE TRIGGER named AFTER INSERT ON runs BEGIN SELECT 1; END',
        'INSERT INTO named VALUES (1), (2)',
      ],
      newer: [
        'CREATE TABLE named (id INTEGER)',
        'CREATE TRIGGER named AFTER INSERT ON runs BEGIN SELECT 1; END',
      ],
      read: 'SELECT id FROM named',
      expected: [{ id: 1 }, { id: 2 }],
    },
    {
      name: 'a virtual table, and no object is stale',
      older: [
        'CREATE VIRTUAL TABLE named USING fts5(id)',
        'CREATE TRIGGER named AFTER INSERT ON runs BEGIN SELECT 1; END',
        "INSERT INTO named VALUES ('a')",
      ],
      newer: [
        'CREATE VIRTUAL TABLE named USING fts5(id)',
        'CREATE TRIGGER named AFTER INSERT ON runs BEGIN SELECT 1; END',
      ],
      read: 'SELECT id FROM named',
      expected: [{ id: 'a' }],
    },
    {
      name: 'its view, and the view is stale',
      older: [
        'CREATE VIEW named AS SELECT 1 AS id',
        'CREATE TRIGGER named INSTEAD OF INSERT ON named BEGIN SELECT 1; END',
      ],
      newer: [
        'CREATE VIEW named AS SELECT 2 AS id',
        'CREATE TRIGGER named INSTEAD OF INSERT ON named BEGIN SELECT 1; END',
      ],
      read: 'SELECT id FROM named',
      expected: [{ id: 2 }],
    },
    {
      name: 'an index, and both are stale',
      older: [
        'CREATE INDEX named ON runs (id)',
        'CREATE TRIGGER named AFTER INSERT ON runs BEGIN SELECT 1; END',
      ],
      newer: [
        'CREATE INDEX named ON runs (id DESC)',
        'CREATE TRIGGER named AFTER INSERT ON runs BEGIN SELECT 2; END',
      ],
      read: 'SELECT id FROM runs INDEXED BY named',
      expected: [{ id: 1 }],
    },
  ],
  ({ name, older, newer, read, expected }) =>
    test(`with rows keep, a trigger can have the name of another object, and each table keeps its rows: ${name}`, async () => {
      await using scratch = await new TemporaryFiles().directory('drift-');
      using database = open(join(scratch.path, 'data.sqlite'));
      database.exec(`CREATE TABLE runs (id INTEGER);
        INSERT INTO runs VALUES (1);
        ${older.join(';')}`);
      const declaration = new SqliteDeclaration(
        ['CREATE TABLE runs (id INTEGER)', ...newer],
        { name: 'test' },
      );

      declaration.apply(database, { rows: 'keep' });

      assert.equal(declaration.drift(database).drift, 'fits');
      assert.deepEqual(rows(database, read), expected);
      assert.deepEqual(rows(database, 'SELECT * FROM runs'), [{ id: 1 }]);
    }),
);

void test.each(
  [
    {
      name: 'an index under the name of a declared trigger',
      leftover: 'CREATE UNIQUE INDEX named ON runs (id)',
      declared: [
        'CREATE TRIGGER named AFTER INSERT ON runs BEGIN SELECT 1; END',
      ],
      objects: ['table log', 'table runs', 'trigger named'],
    },
    {
      name: 'a trigger under the name of a declared index',
      leftover:
        'CREATE TRIGGER named AFTER INSERT ON runs BEGIN DELETE FROM log; END',
      declared: ['CREATE INDEX named ON runs (id)'],
      objects: ['index named', 'table log', 'table runs'],
    },
    {
      name: 'a trigger under the name of its declared table',
      leftover:
        'CREATE TRIGGER runs AFTER INSERT ON runs BEGIN DELETE FROM log; END',
      declared: [],
      objects: ['table log', 'table runs'],
    },
  ],
  ({ name, leftover, declared, objects }) =>
    test(`with rows keep, apply drops an object on a declared table that the declaration does not name, and each table keeps its rows: ${name}`, async () => {
      await using scratch = await new TemporaryFiles().directory('drift-');
      using database = open(join(scratch.path, 'data.sqlite'));
      database.exec(`CREATE TABLE log (id INTEGER);
        CREATE TABLE runs (id INTEGER);
        INSERT INTO log VALUES (1);
        INSERT INTO runs VALUES (1);
        ${leftover}`);
      const declaration = new SqliteDeclaration(
        ['CREATE TABLE runs (id INTEGER)', ...declared],
        { name: 'test' },
      );

      declaration.apply(database, { rows: 'keep' });

      assert.equal(declaration.drift(database).drift, 'fits');
      assert.deepEqual(
        stored(database)
          .filter(({ name }) => name !== ledgerTable.name)
          .map(({ type, name }) => `${String(type)} ${String(name)}`)
          .toSorted(),
        objects,
      );
      assert.deepEqual(rows(database, 'SELECT * FROM runs'), [{ id: 1 }]);
      // A second row of the same id: the index would refuse it, and the
      // trigger would delete the row of log.
      database.exec('INSERT INTO runs VALUES (1)');
      assert.equal(count(database, 'runs'), 2);
      assert.equal(count(database, 'log'), 1);
    }),
);

test('with rows keep, a trigger of the host can have the name of the ledger table, and each apply works', async () => {
  await using scratch = await new TemporaryFiles().directory('drift-');
  using database = open(join(scratch.path, 'data.sqlite'));
  database.exec(`CREATE TABLE cases (id INTEGER);
    CREATE TABLE runs (id INTEGER);
    INSERT INTO cases VALUES (1);
    CREATE TRIGGER ${ledgerTable.name} AFTER INSERT ON cases BEGIN SELECT 1; END`);
  const declaration = new SqliteDeclaration(
    ['CREATE TABLE runs (id INTEGER)'],
    {
      name: 'test',
    },
  );

  declaration.apply(database, { rows: 'keep' });
  declaration.apply(database, { rows: 'keep' });

  assert.equal(declaration.drift(database).drift, 'fits');
  assert.deepEqual(rows(database, 'SELECT * FROM cases'), [{ id: 1 }]);
});

test('with rows keep, a declaration makes a table and a trigger of one name in a new database, and the next apply keeps the rows', async () => {
  await using scratch = await new TemporaryFiles().directory('drift-');
  using database = open(join(scratch.path, 'data.sqlite'));
  const declaration = new SqliteDeclaration(
    [
      'CREATE TABLE named (id INTEGER)',
      'CREATE TABLE runs (id INTEGER)',
      'CREATE TRIGGER named AFTER INSERT ON runs BEGIN SELECT 1; END',
    ],
    { name: 'test' },
  );

  declaration.apply(database, { rows: 'keep' });
  assert.equal(declaration.drift(database).drift, 'fits');
  database.exec('INSERT INTO named VALUES (1), (2)');
  declaration.apply(database, { rows: 'keep' });

  assert.deepEqual(rows(database, 'SELECT * FROM named'), [
    { id: 1 },
    { id: 2 },
  ]);
});

test('with rows keep, a rebuild that breaks a view fails apply, also when the declaration no longer names a trigger of the name of the view', async () => {
  await using scratch = await new TemporaryFiles().directory('drift-');
  using database = open(join(scratch.path, 'data.sqlite'));
  const view = 'CREATE VIEW named AS SELECT label FROM runs';
  new SqliteDeclaration(
    [
      'CREATE TABLE runs (id INTEGER, label TEXT)',
      view,
      'CREATE TRIGGER named AFTER INSERT ON runs BEGIN SELECT 1; END',
    ],
    { name: 'test' },
  ).apply(database, { rows: 'keep' });
  database.exec("INSERT INTO runs VALUES (1, 'a')");
  const before = stored(database);
  const declaration = new SqliteDeclaration(
    ['CREATE TABLE runs (id INTEGER)', view],
    { name: 'test' },
  );

  assert.throws(() => declaration.apply(database, { rows: 'keep' }), {
    message: 'The rebuild breaks the view named.',
  });

  assert.deepEqual(stored(database), before);
  assert.deepEqual(rows(database, 'SELECT * FROM runs'), [
    { id: 1, label: 'a' },
  ]);
});

void test.each(
  [
    {
      name: 'an index under its name in another letter case',
      declared: 'CREATE INDEX NAMED ON runs (id)',
      made: { type: 'index', name: 'NAMED' },
    },
    {
      name: 'a view',
      declared: 'CREATE VIEW named AS SELECT 1 AS id',
      made: { type: 'view', name: 'named' },
    },
  ],
  ({ name, declared, made }) =>
    test(`with rows replace, a stored index whose name the declaration gives to another object is stale, so apply replaces every object of the declaration: ${name}`, async () => {
      await using scratch = await new TemporaryFiles().directory('drift-');
      using database = open(join(scratch.path, 'data.sqlite'));
      database.exec(`CREATE TABLE runs (id INTEGER);
        CREATE INDEX named ON runs (id);
        INSERT INTO runs VALUES (1)`);
      const declaration = new SqliteDeclaration(
        ['CREATE TABLE runs (id INTEGER)', declared],
        { name: 'test' },
      );

      declaration.apply(database, { rows: 'replace' });

      assert.equal(declaration.drift(database).drift, 'fits');
      assert.deepEqual(
        rows(
          database,
          "SELECT type, name FROM sqlite_schema WHERE lower(name) = 'named'",
        ),
        [made],
      );
      assert.equal(count(database, 'runs'), 0);
    }),
);

void test.each(
  [
    {
      name: 'a view, and a child refers to the table with ON DELETE CASCADE',
      foreignKeys: 1,
      declared: [
        'CREATE VIEW jobs AS SELECT 1 AS id',
        'CREATE TABLE tasks (job INTEGER REFERENCES jobs (id) ON DELETE CASCADE)',
      ],
    },
    {
      name: 'a view, and foreign keys are off',
      foreignKeys: 0,
      declared: [
        'CREATE VIEW jobs AS SELECT 1 AS id',
        'CREATE TABLE tasks (job INTEGER REFERENCES jobs (id) ON DELETE CASCADE)',
      ],
    },
    {
      name: 'a view, and the declaration names no other table',
      foreignKeys: 1,
      declared: ['CREATE VIEW jobs AS SELECT 1 AS id'],
    },
    {
      name: 'an index',
      foreignKeys: 1,
      declared: [
        'CREATE TABLE runs (id INTEGER PRIMARY KEY)',
        'CREATE INDEX jobs ON runs (id)',
      ],
    },
    {
      name: 'a view, and apply turned foreign keys off to rebuild another table',
      foreignKeys: 1,
      declared: [
        'CREATE TABLE runs (id INTEGER PRIMARY KEY, at TEXT)',
        'CREATE VIEW jobs AS SELECT 1 AS id',
      ],
    },
  ],
  ({ name, foreignKeys, declared }) =>
    test(`with rows keep, apply refuses a table with rows whose name the declaration gives to another kind of object, with SchemaDriftError naming its rows, and changes nothing: ${name}`, async () => {
      await using scratch = await new TemporaryFiles().directory('drift-');
      using database = open(join(scratch.path, 'data.sqlite'));
      database.exec(`CREATE TABLE jobs (id INTEGER PRIMARY KEY);
        CREATE TABLE tasks (job INTEGER REFERENCES jobs (id) ON DELETE CASCADE);
        CREATE TABLE runs (id INTEGER PRIMARY KEY);
        CREATE TABLE steps (run INTEGER REFERENCES runs (id));
        INSERT INTO jobs VALUES (1), (2);
        INSERT INTO tasks VALUES (1);
        INSERT INTO runs VALUES (1);
        INSERT INTO steps VALUES (1);
        PRAGMA foreign_keys = ${foreignKeys}`);
      const before = stored(database);
      const declaration = new SqliteDeclaration(declared, { name: 'test' });

      assert.throws(
        () => declaration.apply(database, { rows: 'keep' }),
        (error) => {
          assert.ok(error instanceof SchemaDriftError);
          assert.deepEqual(error.objects, [
            { name: 'jobs', kind: 'table', drift: 'removed', rows: 2 },
          ]);
          return true;
        },
      );

      assert.deepEqual(stored(database), before);
      assert.deepEqual(rows(database, 'SELECT * FROM jobs'), [
        { id: 1 },
        { id: 2 },
      ]);
      assert.deepEqual(rows(database, 'SELECT * FROM tasks'), [{ job: 1 }]);
      assert.deepEqual(rows(database, 'SELECT * FROM runs'), [{ id: 1 }]);
      assert.deepEqual(rows(database, 'SELECT * FROM steps'), [{ run: 1 }]);
      assert.equal(pragma(database, 'foreign_keys'), foreignKeys);
      assert.equal(pragma(database, 'legacy_alter_table'), 0);
    }),
);

void test.each(
  [
    { kind: 'view', declared: 'CREATE VIEW jobs AS SELECT 1 AS id' },
    { kind: 'index', declared: 'CREATE INDEX jobs ON runs (id)' },
  ],
  ({ kind, declared }) =>
    test(`with rows keep, an empty table whose name the declaration gives to another kind of object is replaced, and the other tables keep their rows: ${kind}`, async () => {
      await using scratch = await new TemporaryFiles().directory('drift-');
      using database = open(join(scratch.path, 'data.sqlite'));
      new SqliteDeclaration(
        ['CREATE TABLE jobs (id INTEGER)', 'CREATE TABLE runs (id INTEGER)'],
        { name: 'test' },
      ).apply(database, { rows: 'keep' });
      database.exec('INSERT INTO runs VALUES (1)');
      const declaration = new SqliteDeclaration(
        ['CREATE TABLE runs (id INTEGER)', declared],
        { name: 'test' },
      );

      declaration.apply(database, { rows: 'keep' });

      assert.equal(declaration.drift(database).drift, 'fits');
      assert.deepEqual(rows(database, 'SELECT * FROM runs'), [{ id: 1 }]);
      assert.deepEqual(
        ledger(database).filter(({ name }) => name === 'jobs'),
        [{ kind, name: 'jobs', owner: 'test' }],
      );
    }),
);

void test.each(
  [
    {
      name: 'no other change',
      rows: 'keep',
      id: 'INTEGER',
      dropped: [],
      left: 1,
    },
    {
      name: 'and a rebuild of the table that the view read',
      rows: 'keep',
      id: 'INTEGER NOT NULL',
      dropped: [],
      left: 1,
    },
    {
      name: 'and a removed table',
      rows: 'keep',
      id: 'INTEGER',
      dropped: ['CREATE TABLE notes (id INTEGER)'],
      left: 1,
    },
    {
      name: 'and a removed table',
      rows: 'replace',
      id: 'INTEGER',
      dropped: ['CREATE TABLE notes (id INTEGER)'],
      left: 0,
    },
  ] as const,
  ({ name, rows: given, id, dropped, left }) =>
    test(`apply with rows ${given} makes an index under the name of a view that the declaration no longer names, in another letter case: ${name}`, async () => {
      await using scratch = await new TemporaryFiles().directory('drift-');
      using database = open(join(scratch.path, 'data.sqlite'));
      new SqliteDeclaration(
        [
          'CREATE TABLE runs (id INTEGER)',
          'CREATE VIEW named AS SELECT id FROM runs',
          ...dropped,
        ],
        { name: 'test' },
      ).apply(database, { rows: 'keep' });
      database.exec('INSERT INTO runs VALUES (1)');
      const declaration = new SqliteDeclaration(
        [`CREATE TABLE runs (id ${id})`, 'CREATE INDEX NAMED ON runs (id)'],
        { name: 'test' },
      );

      declaration.apply(database, { rows: given });

      assert.deepEqual(declaration.drift(database), {
        drift: 'fits',
        objects: [],
        leftovers: [],
      });
      assert.equal(count(database, 'runs'), left);
      assert.deepEqual(ledger(database), [
        { kind: 'index', name: 'NAMED', owner: 'test' },
        { kind: 'table', name: 'runs', owner: 'test' },
      ]);
    }),
);

void test.each(
  [
    {
      name: 'an index that becomes a view',
      before: 'CREATE INDEX named ON runs (id)',
      after: 'CREATE VIEW named AS SELECT id FROM runs',
      made: { type: 'view', name: 'named' },
    },
    {
      name: 'a view that becomes a table',
      before: 'CREATE VIEW named AS SELECT id FROM runs',
      after: 'CREATE TABLE named (id INTEGER)',
      made: { type: 'table', name: 'named' },
    },
    {
      name: 'a view that goes, and a trigger that takes its name',
      before: 'CREATE VIEW named AS SELECT id FROM runs',
      after: 'CREATE TRIGGER named AFTER INSERT ON runs BEGIN SELECT 1; END',
      made: { type: 'trigger', name: 'named' },
    },
  ],
  ({ name, before, after, made }) =>
    test(`with rows keep, an object without rows gives its name to another kind of object, and the tables keep their rows: ${name}`, async () => {
      await using scratch = await new TemporaryFiles().directory('drift-');
      using database = open(join(scratch.path, 'data.sqlite'));
      const runs = 'CREATE TABLE runs (id INTEGER)';
      new SqliteDeclaration([runs, before], { name: 'test' }).apply(database, {
        rows: 'keep',
      });
      database.exec('INSERT INTO runs VALUES (1)');
      const declaration = new SqliteDeclaration([runs, after], {
        name: 'test',
      });

      declaration.apply(database, { rows: 'keep' });

      assert.equal(declaration.drift(database).drift, 'fits');
      assert.deepEqual(rows(database, 'SELECT * FROM runs'), [{ id: 1 }]);
      assert.deepEqual(
        rows(
          database,
          "SELECT type, name FROM sqlite_schema WHERE name = 'named'",
        ),
        [made],
      );
    }),
);

void test.each(
  [
    {
      name: 'a rebuild drops the column that it reads',
      stored: ['CREATE VIEW labels AS SELECT label FROM runs'],
      declared: [
        'CREATE TABLE runs (id INTEGER)',
        'CREATE VIEW labels AS SELECT label FROM runs',
      ],
    },
    {
      name: 'it is stale too, and a rebuild drops the column that it reads',
      stored: ['CREATE VIEW labels AS SELECT id FROM runs'],
      declared: [
        'CREATE TABLE runs (id INTEGER)',
        'CREATE VIEW labels AS SELECT label FROM runs',
      ],
    },
    {
      name: 'a stale trigger has its name, and a rebuild drops the column that it reads',
      stored: [
        'CREATE VIEW labels AS SELECT label FROM runs',
        'CREATE TRIGGER labels AFTER INSERT ON runs BEGIN SELECT 1; END',
      ],
      declared: [
        'CREATE TABLE runs (id INTEGER)',
        'CREATE VIEW labels AS SELECT label FROM runs',
        'CREATE TRIGGER labels AFTER INSERT ON runs BEGIN SELECT 2; END',
      ],
    },
    {
      name: 'it reads the view that becomes the index',
      stored: ['CREATE VIEW labels AS SELECT id FROM named'],
      declared: [
        'CREATE TABLE runs (id INTEGER, label TEXT)',
        'CREATE VIEW labels AS SELECT id FROM named',
      ],
    },
  ],
  ({ name, stored: made, declared }) =>
    test(`with rows keep, apply that makes a view an index still refuses to break another view, names that view, and changes nothing: ${name}`, async () => {
      await using scratch = await new TemporaryFiles().directory('drift-');
      using database = open(join(scratch.path, 'data.sqlite'));
      new SqliteDeclaration(
        [
          'CREATE TABLE runs (id INTEGER, label TEXT)',
          'CREATE VIEW named AS SELECT id FROM runs',
          ...made,
        ],
        { name: 'test' },
      ).apply(database, { rows: 'keep' });
      database.exec("INSERT INTO runs VALUES (1, 'a')");
      const before = stored(database);
      const claimed = ledger(database);
      const declaration = new SqliteDeclaration(
        [...declared, 'CREATE INDEX named ON runs (id)'],
        { name: 'test' },
      );

      assert.throws(() => declaration.apply(database, { rows: 'keep' }), {
        message: 'The rebuild breaks the view labels.',
      });

      assert.deepEqual(stored(database), before);
      assert.deepEqual(ledger(database), claimed);
      assert.deepEqual(rows(database, 'SELECT * FROM runs'), [
        { id: 1, label: 'a' },
      ]);
      assert.equal(pragma(database, 'foreign_keys'), 1);
      assert.equal(pragma(database, 'legacy_alter_table'), 0);
    }),
);

test('with rows replace, a stale trigger can have the name of a table that another table refers to', async () => {
  await using scratch = await new TemporaryFiles().directory('drift-');
  using database = open(join(scratch.path, 'data.sqlite'));
  database.exec(`CREATE TABLE named (id INTEGER PRIMARY KEY);
    CREATE TABLE cases (run INTEGER REFERENCES named (id));
    CREATE TRIGGER named AFTER INSERT ON cases BEGIN SELECT 1; END;
    INSERT INTO named VALUES (1);
    INSERT INTO cases VALUES (1)`);
  const declaration = new SqliteDeclaration(
    [
      'CREATE TABLE named (id INTEGER PRIMARY KEY)',
      'CREATE TABLE cases (run INTEGER REFERENCES named (id))',
      'CREATE TRIGGER named AFTER INSERT ON cases BEGIN SELECT 2; END',
    ],
    { name: 'test' },
  );

  declaration.apply(database, { rows: 'replace' });

  assert.equal(declaration.drift(database).drift, 'fits');
  assert.equal(count(database, 'named'), 0);
  assert.equal(count(database, 'cases'), 0);
});

test('with rows keep, a rebuilt table loses the indexes and triggers that the declaration does not name, and a view on it stays and works', async () => {
  await using scratch = await new TemporaryFiles().directory('drift-');
  using database = open(join(scratch.path, 'data.sqlite'));
  database.exec(`CREATE TABLE runs (id INTEGER PRIMARY KEY, name TEXT) STRICT;
    CREATE TABLE log (id INTEGER) STRICT;
    CREATE UNIQUE INDEX runs_name ON runs (name);
    CREATE TRIGGER runs_logged AFTER INSERT ON runs BEGIN INSERT INTO log VALUES (new.id); END;
    CREATE VIEW named AS SELECT name FROM runs;
    INSERT INTO runs VALUES (1, 'first')`);
  const declaration = new SqliteDeclaration(
    [
      'CREATE TABLE runs (id INTEGER PRIMARY KEY, name TEXT, at TEXT) STRICT',
      'CREATE INDEX runs_at ON runs (at)',
    ],
    { name: 'test' },
  );

  declaration.apply(database, { rows: 'keep' });

  assert.equal(declaration.drift(database).drift, 'fits');
  assert.deepEqual(
    stored(database)
      .filter(({ type }) => type !== 'table')
      .map(({ name }) => name),
    ['named', 'runs_at'],
  );
  database.exec("INSERT INTO runs (id, name) VALUES (2, 'first')");
  assert.deepEqual(rows(database, 'SELECT * FROM log'), [{ id: 1 }]);
  assert.deepEqual(rows(database, 'SELECT name FROM named ORDER BY name'), [
    { name: 'first' },
    { name: 'first' },
  ]);
});

const chats = [
  'CREATE TABLE chats (id INTEGER PRIMARY KEY, userId TEXT NOT NULL) STRICT',
  'CREATE INDEX idx_chats_userId ON chats (userId)',
] as const;

void test.each(['keep', 'replace'] as const, (kept) =>
  test(`apply with rows ${kept} drops an index and a trigger that a person made on a declared table, keeps the rows, and the drift fits`, async () => {
    await using scratch = await new TemporaryFiles().directory('drift-');
    using database = open(join(scratch.path, 'data.sqlite'));
    const declaration = new SqliteDeclaration(chats, { name: 'test' });
    declaration.apply(database, { rows: 'replace' });
    database.exec(`INSERT INTO chats VALUES (1, 'a'), (2, 'b');
      CREATE INDEX idx_old_chats_userId ON chats (userId);
      CREATE TRIGGER chats_refused BEFORE INSERT ON chats BEGIN SELECT RAISE(ABORT, 'refused'); END`);

    declaration.apply(database, { rows: kept });

    assert.deepEqual(
      stored(database).map(({ type, name }) => ({ type, name })),
      [
        { type: 'table', name: 'chats' },
        { type: 'index', name: 'idx_chats_userId' },
        { type: 'table', name: 'zukhruf_schema_drift' },
      ],
    );
    assert.deepEqual(rows(database, 'SELECT * FROM chats ORDER BY id'), [
      { id: 1, userId: 'a' },
      { id: 2, userId: 'b' },
    ]);
    assert.equal(declaration.drift(database).drift, 'fits');
  }),
);

test('apply keeps an index and a trigger on a table that the declaration does not name, and a view on a declared table', async () => {
  await using scratch = await new TemporaryFiles().directory('drift-');
  using database = open(join(scratch.path, 'data.sqlite'));
  const declaration = new SqliteDeclaration(chats, { name: 'test' });
  declaration.apply(database, { rows: 'replace' });
  database.exec(`CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT) STRICT;
    CREATE INDEX notes_by_body ON notes (body);
    CREATE TRIGGER notes_refused BEFORE INSERT ON notes BEGIN SELECT RAISE(ABORT, 'refused'); END;
    CREATE VIEW chat_users AS SELECT userId FROM chats;
    CREATE INDEX idx_old_chats_userId ON chats (userId)`);

  declaration.apply(database, { rows: 'keep' });

  assert.deepEqual(
    stored(database)
      .filter(({ name }) => name !== 'chats' && name !== 'idx_chats_userId')
      .map(({ type, name }) => ({ type, name })),
    [
      { type: 'view', name: 'chat_users' },
      { type: 'table', name: 'notes' },
      { type: 'index', name: 'notes_by_body' },
      { type: 'trigger', name: 'notes_refused' },
      { type: 'table', name: 'zukhruf_schema_drift' },
    ],
  );
});

test('apply keeps the indexes that the CREATE TABLE of a declared table makes, when it drops an index that a person made', async () => {
  await using scratch = await new TemporaryFiles().directory('drift-');
  using database = open(join(scratch.path, 'data.sqlite'));
  const declaration = new SqliteDeclaration(
    [
      'CREATE TABLE chats (id TEXT PRIMARY KEY, code TEXT UNIQUE, userId TEXT) STRICT',
    ],
    { name: 'test' },
  );
  declaration.apply(database, { rows: 'replace' });
  database.exec('CREATE INDEX chats_by_user ON chats (userId)');

  declaration.apply(database, { rows: 'keep' });

  assert.deepEqual(
    rows(
      database,
      "SELECT name, origin FROM pragma_index_list('chats') ORDER BY name",
    ),
    [
      { name: 'sqlite_autoindex_chats_1', origin: 'pk' },
      { name: 'sqlite_autoindex_chats_2', origin: 'u' },
    ],
  );
});

test('with rows keep, a stale index on a table that fits is made again, and the table keeps its rows', async () => {
  await using scratch = await new TemporaryFiles().directory('drift-');
  using database = open(join(scratch.path, 'data.sqlite'));
  database.exec(`CREATE TABLE runs (id INTEGER PRIMARY KEY, name TEXT) STRICT;
    CREATE INDEX runs_name ON runs (name);
    INSERT INTO runs VALUES (1, 'first')`);
  const declaration = new SqliteDeclaration(
    [
      'CREATE TABLE runs (id INTEGER PRIMARY KEY, name TEXT) STRICT',
      'CREATE UNIQUE INDEX runs_name ON runs (name)',
    ],
    { name: 'test' },
  );

  declaration.apply(database, { rows: 'keep' });

  assert.equal(declaration.drift(database).drift, 'fits');
  assert.equal(count(database, 'runs'), 1);
});

test("with rows keep, a table that refers to itself counts as referenced inside the caller's transaction", async () => {
  await using scratch = await new TemporaryFiles().directory('drift-');
  using database = open(join(scratch.path, 'data.sqlite'));
  database.exec(`CREATE TABLE steps (id INTEGER PRIMARY KEY, after INTEGER REFERENCES steps (id)) STRICT;
    INSERT INTO steps VALUES (1, NULL), (2, 1)`);
  const declaration = new SqliteDeclaration(
    [
      'CREATE TABLE steps (id INTEGER PRIMARY KEY, after INTEGER REFERENCES steps (id), name TEXT) STRICT',
    ],
    { name: 'test' },
  );

  database.exec('BEGIN IMMEDIATE');
  try {
    assert.throws(() => declaration.apply(database, { rows: 'keep' }), {
      message: /needs foreign keys off/,
    });
  } finally {
    database.exec('ROLLBACK');
  }
});

test('with rows keep, a declared trigger on a rebuilt table that names a dropped column fails apply with the error of SQLite, and the table and its rows stay as they were', async () => {
  await using scratch = await new TemporaryFiles().directory('drift-');
  using database = open(join(scratch.path, 'data.sqlite'));
  database.exec(`CREATE TABLE runs (id INTEGER PRIMARY KEY, note TEXT) STRICT;
    CREATE TABLE log (note TEXT) STRICT;
    CREATE TRIGGER runs_gone AFTER DELETE ON runs BEGIN INSERT INTO log VALUES (old.note); END;
    INSERT INTO runs VALUES (1, 'first')`);
  const before = stored(database);
  const declaration = new SqliteDeclaration(
    [
      'CREATE TABLE runs (id INTEGER PRIMARY KEY) STRICT',
      'CREATE TRIGGER runs_gone AFTER DELETE ON runs BEGIN INSERT INTO log VALUES (old.note); END',
    ],
    { name: 'test' },
  );

  assert.throws(() => declaration.apply(database, { rows: 'keep' }), {
    message: 'no such column: old.note',
  });

  assert.deepEqual(stored(database), before);
  assert.deepEqual(rows(database, 'SELECT * FROM runs'), [
    { id: 1, note: 'first' },
  ]);
});

test('with rows keep, a view that names a dropped column of a rebuilt table fails apply, and the table and its rows stay as they were', async () => {
  await using scratch = await new TemporaryFiles().directory('drift-');
  using database = open(join(scratch.path, 'data.sqlite'));
  database.exec(`CREATE TABLE runs (id INTEGER PRIMARY KEY, note TEXT) STRICT;
    CREATE VIEW notes AS SELECT note FROM runs;
    INSERT INTO runs VALUES (1, 'first')`);
  const before = stored(database);
  const declaration = new SqliteDeclaration(
    ['CREATE TABLE runs (id INTEGER PRIMARY KEY) STRICT'],
    { name: 'test' },
  );

  assert.throws(
    () => declaration.apply(database, { rows: 'keep' }),
    (error: Error) => {
      assert.equal(error.message, 'The rebuild breaks the view notes.');
      assert.match(String(error.cause), /no such column: note/);
      return true;
    },
  );

  assert.deepEqual(stored(database), before);
  assert.deepEqual(rows(database, 'SELECT * FROM runs'), [
    { id: 1, note: 'first' },
  ]);
});

test('with rows keep, the declared triggers and the views on a rebuilt table that do not name a dropped column work after apply', async () => {
  await using scratch = await new TemporaryFiles().directory('drift-');
  using database = open(join(scratch.path, 'data.sqlite'));
  database.exec(`CREATE TABLE runs (id INTEGER PRIMARY KEY, name TEXT, note TEXT) STRICT;
    CREATE TABLE log (kind TEXT, id INTEGER) STRICT;
    CREATE TRIGGER runs_added AFTER INSERT ON runs BEGIN INSERT INTO log VALUES ('insert', new.id); END;
    CREATE TRIGGER runs_named AFTER UPDATE OF name ON runs BEGIN INSERT INTO log VALUES ('update', new.id); END;
    CREATE TRIGGER runs_gone AFTER DELETE ON runs BEGIN INSERT INTO log VALUES ('delete', old.id); END;
    CREATE VIEW named AS SELECT id, name FROM runs;
    INSERT INTO runs VALUES (1, 'first', 'gone')`);
  const declaration = new SqliteDeclaration(
    [
      'CREATE TABLE runs (id INTEGER PRIMARY KEY, name TEXT) STRICT',
      "CREATE TRIGGER runs_added AFTER INSERT ON runs BEGIN INSERT INTO log VALUES ('insert', new.id); END",
      "CREATE TRIGGER runs_named AFTER UPDATE OF name ON runs BEGIN INSERT INTO log VALUES ('update', new.id); END",
      "CREATE TRIGGER runs_gone AFTER DELETE ON runs BEGIN INSERT INTO log VALUES ('delete', old.id); END",
    ],
    { name: 'test' },
  );

  declaration.apply(database, { rows: 'keep' });

  assert.equal(declaration.drift(database).drift, 'fits');
  database.exec(`INSERT INTO runs VALUES (2, 'second');
    UPDATE runs SET name = 'renamed' WHERE id = 1;
    DELETE FROM runs WHERE id = 2`);
  assert.deepEqual(rows(database, 'SELECT * FROM log'), [
    { kind: 'insert', id: 1 },
    { kind: 'insert', id: 2 },
    { kind: 'update', id: 1 },
    { kind: 'delete', id: 2 },
  ]);
  assert.deepEqual(rows(database, 'SELECT * FROM named'), [
    { id: 1, name: 'renamed' },
  ]);
});

test('with rows keep, a view that was broken before apply does not fail it', async () => {
  await using scratch = await new TemporaryFiles().directory('drift-');
  using database = open(join(scratch.path, 'data.sqlite'));
  database.exec(`CREATE TABLE runs (id INTEGER PRIMARY KEY) STRICT;
    CREATE VIEW lost AS SELECT missing FROM runs;
    INSERT INTO runs VALUES (1)`);
  const declaration = new SqliteDeclaration(
    ['CREATE TABLE runs (id INTEGER PRIMARY KEY, name TEXT) STRICT'],
    { name: 'test' },
  );

  declaration.apply(database, { rows: 'keep' });

  assert.equal(declaration.drift(database).drift, 'fits');
  assert.deepEqual(rows(database, 'SELECT * FROM runs'), [
    { id: 1, name: null },
  ]);
});

void test.each(['keep', 'replace'] as const, (kept) =>
  test(`a trigger on another table that was broken before apply does not fail it, with rows ${kept}`, async () => {
    await using scratch = await new TemporaryFiles().directory('drift-');
    using database = open(join(scratch.path, 'data.sqlite'));
    database.exec(`CREATE TABLE runs (id INTEGER PRIMARY KEY) STRICT;
      CREATE TABLE log (id INTEGER) STRICT;
      CREATE TRIGGER log_added AFTER INSERT ON log BEGIN
        SELECT missing FROM runs;
      END;
      INSERT INTO runs VALUES (1)`);
    const declaration = new SqliteDeclaration(
      ['CREATE TABLE runs (id INTEGER PRIMARY KEY, name TEXT) STRICT'],
      { name: 'test' },
    );

    declaration.apply(database, { rows: kept });

    assert.equal(declaration.drift(database).drift, 'fits');
  }),
);

test('with rows keep, a rebuild that drops a column that a trigger on another table reads fails apply with the error of SQLite, and the tables and their rows stay as they were', async () => {
  await using scratch = await new TemporaryFiles().directory('drift-');
  using database = open(join(scratch.path, 'data.sqlite'));
  database.exec(`CREATE TABLE customers (id INTEGER PRIMARY KEY, legacy_code TEXT) STRICT;
    CREATE TABLE orders (id INTEGER PRIMARY KEY, customer INTEGER, code TEXT) STRICT;
    CREATE TRIGGER orders_added AFTER INSERT ON orders BEGIN
      UPDATE orders SET code = (SELECT legacy_code FROM customers WHERE id = new.customer) WHERE id = new.id;
    END;
    INSERT INTO customers VALUES (1, 'c1');
    INSERT INTO orders (id, customer) VALUES (1, 1)`);
  const before = stored(database);
  const declaration = new SqliteDeclaration(
    ['CREATE TABLE customers (id INTEGER PRIMARY KEY) STRICT'],
    { name: 'test' },
  );

  assert.throws(() => declaration.apply(database, { rows: 'keep' }), {
    message: 'no such column: legacy_code',
  });

  assert.deepEqual(stored(database), before);
  assert.deepEqual(rows(database, 'SELECT * FROM customers'), [
    { id: 1, legacy_code: 'c1' },
  ]);
  assert.deepEqual(rows(database, 'SELECT * FROM orders'), [
    { id: 1, customer: 1, code: 'c1' },
  ]);
});

test('with rows replace, a replace that drops a column that a trigger on another table reads fails apply with the error of SQLite, and the tables and their rows stay as they were', async () => {
  await using scratch = await new TemporaryFiles().directory('drift-');
  using database = open(join(scratch.path, 'data.sqlite'));
  database.exec(`CREATE TABLE chunks (id INTEGER PRIMARY KEY, document INTEGER) STRICT;
    CREATE TABLE documents (id INTEGER PRIMARY KEY) STRICT;
    CREATE TRIGGER documents_gone AFTER DELETE ON documents BEGIN
      DELETE FROM chunks WHERE document = old.id;
    END;
    INSERT INTO chunks VALUES (1, 1);
    INSERT INTO documents VALUES (1)`);
  const before = stored(database);
  const declaration = new SqliteDeclaration(
    ['CREATE TABLE chunks (id INTEGER PRIMARY KEY) STRICT'],
    { name: 'test' },
  );

  assert.throws(() => declaration.apply(database, { rows: 'replace' }), {
    message: 'no such column: document',
  });

  assert.deepEqual(stored(database), before);
  assert.deepEqual(rows(database, 'SELECT * FROM chunks'), [
    { id: 1, document: 1 },
  ]);
  assert.deepEqual(rows(database, 'SELECT * FROM documents'), [{ id: 1 }]);
});

void test.each(['keep', 'replace'] as const, (kept) =>
  test(`a change that keeps the columns that a trigger on another table reads applies, with rows ${kept}, and the trigger works after it`, async () => {
    await using scratch = await new TemporaryFiles().directory('drift-');
    using database = open(join(scratch.path, 'data.sqlite'));
    database.exec(`CREATE TABLE chunks (id INTEGER PRIMARY KEY, document INTEGER) STRICT;
      CREATE TABLE documents (id INTEGER PRIMARY KEY) STRICT;
      CREATE TRIGGER documents_gone AFTER DELETE ON documents BEGIN
        DELETE FROM chunks WHERE document = old.id;
      END;
      INSERT INTO chunks VALUES (1, 1);
      INSERT INTO documents VALUES (1)`);
    const declaration = new SqliteDeclaration(
      [
        'CREATE TABLE chunks (id INTEGER PRIMARY KEY, document INTEGER, note TEXT) STRICT',
      ],
      { name: 'test' },
    );

    declaration.apply(database, { rows: kept });

    assert.equal(declaration.drift(database).drift, 'fits');
    database.exec(`INSERT INTO chunks VALUES (2, 1, 'second');
      INSERT INTO chunks VALUES (3, 2, 'third');
      DELETE FROM documents WHERE id = 1`);
    assert.deepEqual(rows(database, 'SELECT id FROM chunks'), [{ id: 3 }]);
  }),
);

test('with rows replace, a stale AUTOINCREMENT table is replaced and the declaration fits', async () => {
  await using scratch = await new TemporaryFiles().directory('drift-');
  using database = open(join(scratch.path, 'data.sqlite'));
  database.exec(`CREATE TABLE jobs (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT) STRICT;
    INSERT INTO jobs (name) VALUES ('first')`);
  const declaration = new SqliteDeclaration(
    [
      'CREATE TABLE jobs (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, at TEXT) STRICT',
    ],
    { name: 'test' },
  );

  assert.equal(declaration.drift(database).drift, 'stale');
  declaration.apply(database, { rows: 'replace' });

  assert.equal(declaration.drift(database).drift, 'fits');
  assert.equal(count(database, 'jobs'), 0);
});

test('with rows replace, a stale FTS5 table is replaced, the declaration fits, and MATCH finds the new rows', async () => {
  await using scratch = await new TemporaryFiles().directory('drift-');
  using database = open(join(scratch.path, 'data.sqlite'));
  database.exec(`CREATE VIRTUAL TABLE m_fts USING fts5(body);
    INSERT INTO m_fts VALUES ('old')`);
  const declaration = new SqliteDeclaration(
    ['CREATE VIRTUAL TABLE m_fts USING fts5(body, title)'],
    { name: 'test' },
  );

  assert.equal(declaration.drift(database).drift, 'stale');
  declaration.apply(database, { rows: 'replace' });

  assert.equal(declaration.drift(database).drift, 'fits');
  database.exec("INSERT INTO m_fts VALUES ('new body', 'new title')");
  assert.deepEqual(
    rows(
      database,
      "SELECT body, title FROM m_fts WHERE m_fts MATCH 'title:new'",
    ),
    [{ body: 'new body', title: 'new title' }],
  );
});

test('an AUTOINCREMENT declaration that the database does not store is missing, when another table already made sqlite_sequence', async () => {
  await using scratch = await new TemporaryFiles().directory('drift-');
  using database = open(join(scratch.path, 'data.sqlite'));
  database.exec(
    'CREATE TABLE notes (id INTEGER PRIMARY KEY AUTOINCREMENT, body TEXT) STRICT',
  );
  const declaration = new SqliteDeclaration(
    [
      'CREATE TABLE jobs (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT) STRICT',
    ],
    { name: 'test' },
  );

  assert.equal(declaration.drift(database).drift, 'missing');
});

void test.each(
  [
    [
      'CREATE TABLE notes (body TEXT) STRICT',
      'CREATE TABLE notes (body TEXT, at TEXT) STRICT',
      'rowid',
    ],
    [
      'CREATE TABLE notes (rowid TEXT, body TEXT) STRICT',
      'CREATE TABLE notes (rowid TEXT, body TEXT, at TEXT) STRICT',
      '_rowid_',
    ],
    [
      'CREATE TABLE notes (rowid TEXT, _rowid_ TEXT, body TEXT) STRICT',
      'CREATE TABLE notes (rowid TEXT, _rowid_ TEXT, body TEXT, at TEXT) STRICT',
      'oid',
    ],
  ] as const,
  ([older, newer, id]) =>
    test(`with rows keep, a table without INTEGER PRIMARY KEY keeps the rowid of each row, also when a column is named rowid: read by ${id}`, async () => {
      await using scratch = await new TemporaryFiles().directory('drift-');
      using database = open(join(scratch.path, 'data.sqlite'));
      database.exec(`${older};
      INSERT INTO notes (body) VALUES ('a'), ('b'), ('c');
      DELETE FROM notes WHERE body = 'a'`);
      const declaration = new SqliteDeclaration([newer], { name: 'test' });

      declaration.apply(database, { rows: 'keep' });

      assert.equal(declaration.drift(database).drift, 'fits');
      assert.deepEqual(
        rows(database, `SELECT ${id} AS id, body FROM notes ORDER BY body`),
        [
          { id: 2, body: 'b' },
          { id: 3, body: 'c' },
        ],
      );
    }),
);

void test.each(
  [
    [
      'DELETE FROM jobs WHERE id = 3',
      [
        { id: 1, name: 'a' },
        { id: 2, name: 'b' },
      ],
    ],
    ['DELETE FROM jobs', []],
  ] as const,
  ([deleted, kept]) =>
    test(`with rows keep, an AUTOINCREMENT table keeps its counter, so the id of a deleted row is not used again, also when no row is left: ${deleted}`, async () => {
      await using scratch = await new TemporaryFiles().directory('drift-');
      using database = open(join(scratch.path, 'data.sqlite'));
      database.exec(`CREATE TABLE jobs (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT) STRICT;
      INSERT INTO jobs (name) VALUES ('a'), ('b'), ('c');
      ${deleted}`);
      const declaration = new SqliteDeclaration(
        [
          'CREATE TABLE jobs (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, at TEXT) STRICT',
        ],
        { name: 'test' },
      );

      declaration.apply(database, { rows: 'keep' });
      database.exec("INSERT INTO jobs (name) VALUES ('d')");

      assert.equal(declaration.drift(database).drift, 'fits');
      assert.deepEqual(
        rows(database, 'SELECT id, name FROM jobs ORDER BY id'),
        [...kept, { id: 4, name: 'd' }],
      );
    }),
);

test('with rows keep, a table that loses AUTOINCREMENT keeps its rows and rowids, and sqlite_sequence has no row for it', async () => {
  await using scratch = await new TemporaryFiles().directory('drift-');
  using database = open(join(scratch.path, 'data.sqlite'));
  database.exec(`CREATE TABLE jobs (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT) STRICT;
    INSERT INTO jobs (name) VALUES ('a'), ('b'), ('c');
    DELETE FROM jobs WHERE id = 3`);
  const declaration = new SqliteDeclaration(
    ['CREATE TABLE jobs (id INTEGER PRIMARY KEY, name TEXT) STRICT'],
    { name: 'test' },
  );

  declaration.apply(database, { rows: 'keep' });

  assert.equal(declaration.drift(database).drift, 'fits');
  assert.deepEqual(rows(database, 'SELECT id, name FROM jobs ORDER BY id'), [
    { id: 1, name: 'a' },
    { id: 2, name: 'b' },
  ]);
  assert.deepEqual(
    rows(database, "SELECT seq FROM sqlite_sequence WHERE name = 'jobs'"),
    [],
  );
});

void test.each(
  [
    'id INTEGER PRIMARY KEY /* no AUTOINCREMENT */, name TEXT',
    'id INTEGER PRIMARY KEY, -- no AUTOINCREMENT\n name TEXT',
    "id INTEGER PRIMARY KEY, name TEXT, note TEXT DEFAULT 'it''s not AUTOINCREMENT'",
    'id INTEGER PRIMARY KEY, name TEXT, "no "" AUTOINCREMENT" TEXT',
    'id INTEGER PRIMARY KEY, name TEXT, `AUTOINCREMENT` TEXT',
    'id INTEGER PRIMARY KEY, name TEXT, [AUTOINCREMENT] TEXT',
    'id INTEGER PRIMARY KEY, name TEXT, autoincrement$ TEXT',
  ],
  (columns) =>
    test(`with rows keep, a table that loses AUTOINCREMENT has no row in sqlite_sequence, also when a comment, a string or a name holds the word: ${columns}`, async () => {
      await using scratch = await new TemporaryFiles().directory('drift-');
      using database = open(join(scratch.path, 'data.sqlite'));
      database.exec(`CREATE TABLE jobs (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT) STRICT;
      INSERT INTO jobs (name) VALUES ('a'), ('b')`);
      const declaration = new SqliteDeclaration(
        [`CREATE TABLE jobs (${columns}) STRICT`],
        { name: 'test' },
      );

      declaration.apply(database, { rows: 'keep' });

      assert.equal(declaration.drift(database).drift, 'fits');
      assert.deepEqual(
        rows(database, "SELECT seq FROM sqlite_sequence WHERE name = 'jobs'"),
        [],
      );
    }),
);

void test.each(
  [
    {
      keyword: 'in lower case and next to a comment',
      key: 'PRIMARY KEY/* never reused */autoincrement',
    },
    {
      keyword: 'behind a U+FEFF, which SQLite reads as a space',
      key: 'PRIMARY KEY \u{FEFF}AUTOINCREMENT',
    },
  ],
  ({ keyword, key }) =>
    test(`with rows keep, a table keeps its counter when its autoincrement is ${keyword}`, async () => {
      await using scratch = await new TemporaryFiles().directory('drift-');
      using database = open(join(scratch.path, 'data.sqlite'));
      database.exec(`CREATE TABLE jobs (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT) STRICT;
      INSERT INTO jobs (name) VALUES ('a'), ('b'), ('c');
      DELETE FROM jobs WHERE id = 3`);
      const declaration = new SqliteDeclaration(
        [`CREATE TABLE jobs (id INTEGER ${key}, name TEXT, at TEXT) STRICT`],
        { name: 'test' },
      );

      declaration.apply(database, { rows: 'keep' });

      assert.deepEqual(
        rows(database, "SELECT seq FROM sqlite_sequence WHERE name = 'jobs'"),
        [{ seq: 3 }],
      );
    }),
);

void test.each(
  [
    {
      side: 'declared',
      older: 'id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT',
      newer: 'rowid INTEGER PRIMARY KEY AUTOINCREMENT, _rowid_ TEXT, oid TEXT',
    },
    {
      side: 'stored',
      older: 'rowid INTEGER PRIMARY KEY AUTOINCREMENT, _rowid_ TEXT, oid TEXT',
      newer: 'id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT',
    },
  ],
  ({ side, older, newer }) =>
    test(`with rows keep, an AUTOINCREMENT table that shares no column with its declaration keeps no row and gives the id 1 again, when the columns of the ${side} table take the three names of the rowid`, async () => {
      await using scratch = await new TemporaryFiles().directory('drift-');
      using database = open(join(scratch.path, 'data.sqlite'));
      database.exec(`CREATE TABLE jobs (${older}) STRICT;
      INSERT INTO jobs DEFAULT VALUES;
      INSERT INTO jobs DEFAULT VALUES`);
      const declaration = new SqliteDeclaration(
        [`CREATE TABLE jobs (${newer}) STRICT`],
        { name: 'test' },
      );

      declaration.apply(database, { rows: 'keep' });

      assert.equal(declaration.drift(database).drift, 'fits');
      assert.equal(count(database, 'jobs'), 0);
      database.exec('INSERT INTO jobs DEFAULT VALUES');
      assert.deepEqual(rows(database, 'SELECT last_insert_rowid() AS id'), [
        { id: 1 },
      ]);
    }),
);

test('with rows keep, a WITHOUT ROWID table that shares no column with its AUTOINCREMENT declaration keeps no row and gives the id 1, also when sqlite_sequence has a leftover row for it', async () => {
  await using scratch = await new TemporaryFiles().directory('drift-');
  using database = open(join(scratch.path, 'data.sqlite'));
  // SQLite makes sqlite_sequence with the first AUTOINCREMENT table.
  database.exec(`CREATE TABLE runs (id INTEGER PRIMARY KEY AUTOINCREMENT) STRICT;
    CREATE TABLE jobs (id INTEGER PRIMARY KEY, name TEXT) STRICT, WITHOUT ROWID;
    INSERT INTO jobs VALUES (1, 'a');
    INSERT INTO sqlite_sequence (name, seq) VALUES ('jobs', 3)`);
  const declaration = new SqliteDeclaration(
    [
      'CREATE TABLE jobs (number INTEGER PRIMARY KEY AUTOINCREMENT, note TEXT) STRICT',
    ],
    { name: 'test' },
  );

  declaration.apply(database, { rows: 'keep' });

  assert.equal(declaration.drift(database).drift, 'fits');
  assert.equal(count(database, 'jobs'), 0);
  database.exec('INSERT INTO jobs DEFAULT VALUES');
  assert.deepEqual(rows(database, 'SELECT last_insert_rowid() AS id'), [
    { id: 1 },
  ]);
});

test('with rows keep, a table that loses AUTOINCREMENT and changes the case of its name writes its counter into a leftover row of sqlite_sequence that has the new name', async () => {
  await using scratch = await new TemporaryFiles().directory('drift-');
  using database = open(join(scratch.path, 'data.sqlite'));
  database.exec(`CREATE TABLE jobs (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT) STRICT;
    INSERT INTO jobs VALUES (5, 'a');
    INSERT INTO sqlite_sequence (name, seq) VALUES ('JOBS', 77)`);
  const declaration = new SqliteDeclaration(
    ['CREATE TABLE JOBS (id INTEGER PRIMARY KEY, name TEXT) STRICT'],
    { name: 'test' },
  );

  declaration.apply(database, { rows: 'keep' });

  assert.equal(declaration.drift(database).drift, 'fits');
  assert.deepEqual(rows(database, 'SELECT id, name FROM JOBS'), [
    { id: 5, name: 'a' },
  ]);
  assert.deepEqual(rows(database, 'SELECT name, seq FROM sqlite_sequence'), [
    { name: 'JOBS', seq: 5 },
  ]);
});

test('with rows keep, a stale virtual table fails apply before any change, and its index still finds the right rows', async () => {
  await using scratch = await new TemporaryFiles().directory('drift-');
  using database = open(join(scratch.path, 'data.sqlite'));
  database.exec(`CREATE TABLE docs (id INTEGER PRIMARY KEY, body TEXT) STRICT;
    CREATE VIRTUAL TABLE docs_fts USING fts5(body, content='docs', content_rowid='id');
    INSERT INTO docs VALUES (10, 'apple'), (20, 'banana');
    INSERT INTO docs_fts (rowid, body) SELECT id, body FROM docs`);
  const before = stored(database);
  const declaration = new SqliteDeclaration(
    [
      'CREATE TABLE docs (id INTEGER PRIMARY KEY, body TEXT) STRICT',
      "CREATE VIRTUAL TABLE docs_fts USING fts5(body, content='docs', content_rowid='id', prefix='2')",
    ],
    { name: 'test' },
  );

  assert.throws(() => declaration.apply(database, { rows: 'keep' }), {
    message:
      "The virtual table docs_fts cannot keep its rows: declare it in its own declaration, and apply that one with rows: 'replace'.",
  });

  assert.deepEqual(stored(database), before);
  assert.deepEqual(
    rows(database, "SELECT rowid FROM docs_fts WHERE docs_fts MATCH 'banana'"),
    [{ rowid: 20 }],
  );
});

void test.each(
  [
    'CREATE TABLE events (at TEXT) STRICT; CREATE TABLE notes (body TEXT) STRICT',
    'CREATE TABLE events (at TEXT) STRICT; notes',
    'CREATE TABLE events (at TEXT) STRICT; /* a */ notes /* b */',
  ],
  (element) =>
    test(`an element with two statements fails when the declaration is made: ${element}`, () => {
      assert.throws(() => new SqliteDeclaration([element], { name: 'test' }), {
        message: `An element of a declaration holds one statement. This element holds more: ${element}`,
      });
    }),
);

test('an element of one statement with a closing semicolon and a comment does not fail when the declaration is made', async () => {
  await using scratch = await new TemporaryFiles().directory('drift-');
  using database = open(join(scratch.path, 'data.sqlite'));
  const declaration = new SqliteDeclaration(
    ['CREATE TABLE events (at TEXT) STRICT; -- the log'],
    { name: 'test' },
  );
  declaration.apply(database, { rows: 'replace' });

  assert.equal(declaration.drift(database).drift, 'fits');
  assert.deepEqual(stored(database), [
    {
      type: 'table',
      name: 'events',
      sql: 'CREATE TABLE events (at TEXT) STRICT',
    },
    ledgerTable,
  ]);
});

void test.each(
  [
    'CREATE TABLE IF NOT EXISTS events (at TEXT) STRICT',
    'CREATE TEMP TABLE scratch (at TEXT) STRICT',
    "INSERT INTO events VALUES ('2026-10-23')",
  ],
  (element) =>
    test(`an element that makes no object fails when the declaration is made: ${element}`, () => {
      assert.throws(
        () =>
          new SqliteDeclaration(
            ['CREATE TABLE events (at TEXT) STRICT', element],
            { name: 'test' },
          ),
        {
          message: `An element of a declaration makes one object. This element makes none: ${element}`,
        },
      );
    }),
);

test('with rows keep, a WITHOUT ROWID table keeps its rows', async () => {
  await using scratch = await new TemporaryFiles().directory('drift-');
  using database = open(join(scratch.path, 'data.sqlite'));
  database.exec(`CREATE TABLE tags (name TEXT PRIMARY KEY) STRICT, WITHOUT ROWID;
    INSERT INTO tags VALUES ('a'), ('b')`);
  const declaration = new SqliteDeclaration(
    [
      'CREATE TABLE tags (name TEXT PRIMARY KEY, color TEXT) STRICT, WITHOUT ROWID',
    ],
    { name: 'test' },
  );

  declaration.apply(database, { rows: 'keep' });

  assert.equal(declaration.drift(database).drift, 'fits');
  assert.deepEqual(rows(database, 'SELECT * FROM tags ORDER BY name'), [
    { name: 'a', color: null },
    { name: 'b', color: null },
  ]);
});

void test.each(
  [
    {
      name: 'a table that becomes a virtual table',
      older: 'CREATE TABLE notes (body TEXT)',
      newer: 'CREATE VIRTUAL TABLE notes USING fts5(body)',
    },
    {
      name: 'a virtual table that becomes a table',
      older: 'CREATE VIRTUAL TABLE notes USING fts5(body)',
      newer: 'CREATE TABLE notes (body TEXT)',
    },
  ],
  ({ name, older, newer }) =>
    test(`with rows keep, ${name} fails apply before any change`, async () => {
      await using scratch = await new TemporaryFiles().directory('drift-');
      using database = open(join(scratch.path, 'data.sqlite'));
      database.exec(`${older};
      INSERT INTO notes VALUES ('kept')`);
      const before = stored(database);
      const declaration = new SqliteDeclaration([newer], { name: 'test' });

      assert.throws(() => declaration.apply(database, { rows: 'keep' }), {
        message:
          "The virtual table notes cannot keep its rows: declare it in its own declaration, and apply that one with rows: 'replace'.",
      });

      assert.deepEqual(stored(database), before);
      assert.deepEqual(rows(database, 'SELECT body FROM notes'), [
        { body: 'kept' },
      ]);
    }),
);

void test.each(
  [
    {
      name: 'a column that becomes the INTEGER PRIMARY KEY keeps its values',
      older: 'CREATE TABLE notes (id INTEGER, body TEXT) STRICT',
      ids: [100, 200],
    },
    {
      name: 'a new INTEGER PRIMARY KEY takes the old rowids',
      older: 'CREATE TABLE notes (body TEXT) STRICT',
      ids: [2, 3],
    },
  ],
  ({ name, older, ids }) =>
    test(`with rows keep, ${name}`, async () => {
      await using scratch = await new TemporaryFiles().directory('drift-');
      using database = open(join(scratch.path, 'data.sqlite'));
      database.exec(`${older};
      INSERT INTO notes (body) VALUES ('a'), ('b'), ('c');
      DELETE FROM notes WHERE body = 'a'`);
      if (older.includes('id INTEGER'))
        database.exec(`UPDATE notes SET id = rowid * 100 - 100`);
      const declaration = new SqliteDeclaration(
        ['CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT) STRICT'],
        { name: 'test' },
      );

      declaration.apply(database, { rows: 'keep' });

      assert.equal(declaration.drift(database).drift, 'fits');
      assert.deepEqual(
        rows(database, 'SELECT id, body FROM notes ORDER BY id'),
        [
          { id: ids[0], body: 'b' },
          { id: ids[1], body: 'c' },
        ],
      );
    }),
);

test('with a dev database that loads sqlite-vec, a vec0 declaration goes from missing to fits, and with rows replace a new dimension fits after apply', async () => {
  await using scratch = await new TemporaryFiles().directory('drift-');
  using database = open(join(scratch.path, 'data.sqlite'), {
    allowExtension: true,
  });
  database.loadExtension(sqliteVec.getLoadablePath());
  const devDatabase = () => {
    const dev = open(':memory:', { allowExtension: true });
    dev.loadExtension(sqliteVec.getLoadablePath());
    return dev;
  };
  const four = new SqliteDeclaration(
    ['CREATE VIRTUAL TABLE vectors USING vec0(embedding float[4])'],
    { name: 'test', devDatabase },
  );

  assert.equal(four.drift(database).drift, 'missing');
  four.apply(database, { rows: 'replace' });
  assert.equal(four.drift(database).drift, 'fits');

  const eight = new SqliteDeclaration(
    ['CREATE VIRTUAL TABLE vectors USING vec0(embedding float[8])'],
    { name: 'test', devDatabase },
  );
  assert.equal(eight.drift(database).drift, 'stale');
  eight.apply(database, { rows: 'replace' });

  assert.equal(eight.drift(database).drift, 'fits');
  database
    .prepare('INSERT INTO vectors (rowid, embedding) VALUES (1, ?)')
    .run(JSON.stringify([1, 2, 3, 4, 5, 6, 7, 8]));
  assert.equal(count(database, 'vectors'), 1);
});

test('with a dev database that registers a function, an index on an expression that calls it is declared, and apply makes it', async () => {
  await using scratch = await new TemporaryFiles().directory('drift-');
  using database = open(join(scratch.path, 'data.sqlite'));
  const slug = (title: unknown) =>
    String(title).toLowerCase().replaceAll(' ', '-');
  database.function('slug', { deterministic: true }, slug);
  const declaration = new SqliteDeclaration(
    [
      'CREATE TABLE pages (title TEXT NOT NULL) STRICT',
      'CREATE UNIQUE INDEX pages_slug ON pages (slug(title))',
    ],
    {
      name: 'test',
      devDatabase: () => {
        const dev = open(':memory:');
        dev.function('slug', { deterministic: true }, slug);
        return dev;
      },
    },
  );

  assert.equal(declaration.drift(database).drift, 'missing');
  declaration.apply(database, { rows: 'replace' });

  assert.equal(declaration.drift(database).drift, 'fits');
  database.exec("INSERT INTO pages VALUES ('Read Me')");
  assert.throws(() => database.exec("INSERT INTO pages VALUES ('read me')"), {
    message: /UNIQUE constraint failed/,
  });
});

test('a dev database that already holds an object fails when the declaration is made', () => {
  assert.throws(
    () =>
      new SqliteDeclaration(['CREATE TABLE events (at TEXT) STRICT'], {
        name: 'test',
        devDatabase: () => {
          const dev = open(':memory:');
          dev.exec('CREATE TABLE notes (body TEXT)');
          return dev;
        },
      }),
    { message: 'The dev database must be empty. It holds notes.' },
  );
});

test('drift of a new database lists each declared object as missing, with its kind, in the order of the declaration', async () => {
  await using scratch = await new TemporaryFiles().directory('drift-');
  using database = open(join(scratch.path, 'data.sqlite'));
  const declaration = new SqliteDeclaration(
    [
      'CREATE TABLE runs (id INTEGER PRIMARY KEY, name TEXT) STRICT',
      'CREATE VIRTUAL TABLE runs_fts USING fts5(name)',
      'CREATE INDEX runs_name ON runs (name)',
      'CREATE VIEW named AS SELECT name FROM runs',
      'CREATE TRIGGER runs_added AFTER INSERT ON runs BEGIN INSERT INTO runs_fts (name) VALUES (new.name); END',
    ],
    { name: 'test' },
  );

  assert.deepEqual(declaration.drift(database), {
    drift: 'missing',
    objects: [
      { name: 'runs', kind: 'table', drift: 'missing' },
      { name: 'runs_fts', kind: 'virtual table', drift: 'missing' },
      { name: 'runs_name', kind: 'index', drift: 'missing' },
      { name: 'named', kind: 'view', drift: 'missing' },
      { name: 'runs_added', kind: 'trigger', drift: 'missing' },
    ],
    leftovers: [],
  });
});

test('drift of a database that stores some objects as declared lists only the stale and the missing ones, in the order of the declaration', async () => {
  await using scratch = await new TemporaryFiles().directory('drift-');
  using database = open(join(scratch.path, 'data.sqlite'));
  database.exec(`CREATE TABLE runs (id INTEGER PRIMARY KEY) STRICT;
    CREATE TABLE notes (body TEXT) STRICT;
    CREATE VIEW latest AS SELECT max(id) AS id FROM runs`);
  const declaration = new SqliteDeclaration(
    [
      'CREATE TABLE notes (body TEXT) STRICT',
      'CREATE TABLE runs (id INTEGER PRIMARY KEY, name TEXT) STRICT',
      'CREATE INDEX runs_name ON runs (name)',
      'CREATE VIEW latest AS SELECT max(id) AS id, name FROM runs',
    ],
    { name: 'test' },
  );

  assert.deepEqual(declaration.drift(database), {
    drift: 'stale',
    objects: [
      { name: 'runs', kind: 'table', drift: 'stale' },
      { name: 'runs_name', kind: 'index', drift: 'missing' },
      { name: 'latest', kind: 'view', drift: 'stale' },
    ],
    leftovers: [],
  });
});

test('drift of a database that stores each object as declared fits and lists no object', async () => {
  await using scratch = await new TemporaryFiles().directory('drift-');
  using database = open(join(scratch.path, 'data.sqlite'));
  const declaration = new SqliteDeclaration(
    [
      'CREATE TABLE runs (id INTEGER PRIMARY KEY) STRICT',
      'CREATE VIEW latest AS SELECT max(id) AS id FROM runs',
    ],
    { name: 'test' },
  );
  declaration.apply(database, { rows: 'replace' });

  assert.deepEqual(declaration.drift(database), {
    drift: 'fits',
    objects: [],
    leftovers: [],
  });
});

test('check of a database that does not store the declaration as declared throws SchemaDriftError, which names each missing or stale object, and changes nothing', async () => {
  await using scratch = await new TemporaryFiles().directory('drift-');
  using database = open(join(scratch.path, 'data.sqlite'));
  database.exec('CREATE TABLE runs (id INTEGER PRIMARY KEY) STRICT');
  const before = stored(database);
  const declaration = new SqliteDeclaration(
    [
      'CREATE TABLE runs (id INTEGER PRIMARY KEY, name TEXT) STRICT',
      'CREATE INDEX runs_name ON runs (name)',
    ],
    { name: 'test' },
  );

  assert.throws(
    () => declaration.check(database),
    (error: unknown) => {
      assert.ok(error instanceof SchemaDriftError);
      assert.equal(error.name, 'SchemaDriftError');
      assert.deepEqual(error.objects, [
        { name: 'runs', kind: 'table', drift: 'stale' },
        { name: 'runs_name', kind: 'index', drift: 'missing' },
      ]);
      assert.equal(
        error.message,
        `The database does not store the declaration as declared:
  runs (table) is stale.
  runs_name (index) is missing.
Apply the declaration.`,
      );
      return true;
    },
  );

  assert.deepEqual(stored(database), before);
});

test('check of a new database throws SchemaDriftError and makes no object', async () => {
  await using scratch = await new TemporaryFiles().directory('drift-');
  using database = open(join(scratch.path, 'data.sqlite'));
  const declaration = new SqliteDeclaration(
    ['CREATE TABLE runs (id INTEGER PRIMARY KEY) STRICT'],
    { name: 'test' },
  );

  assert.throws(() => declaration.check(database), {
    name: 'SchemaDriftError',
    objects: [{ name: 'runs', kind: 'table', drift: 'missing' }],
  });

  assert.deepEqual(stored(database), []);
});

test('check of a database that stores each object as declared passes, also on a database opened read-only', async () => {
  await using scratch = await new TemporaryFiles().directory('drift-');
  const path = join(scratch.path, 'data.sqlite');
  const declaration = new SqliteDeclaration(
    [
      'CREATE TABLE runs (id INTEGER PRIMARY KEY) STRICT',
      'CREATE INDEX runs_id ON runs (id)',
    ],
    { name: 'test' },
  );
  {
    using writer = open(path);
    declaration.apply(writer, { rows: 'replace' });
  }
  using reader = open(path, { readOnly: true });

  declaration.check(reader);
});

test('one declaration applies with the rows that each call gives: keep keeps the rows of a stale table, and replace drops them', async () => {
  await using scratch = await new TemporaryFiles().directory('drift-');
  using kept = open(join(scratch.path, 'kept.sqlite'));
  using replaced = open(join(scratch.path, 'replaced.sqlite'));
  for (const database of [kept, replaced])
    database.exec(`CREATE TABLE runs (id INTEGER PRIMARY KEY) STRICT;
      INSERT INTO runs VALUES (1)`);
  const declaration = new SqliteDeclaration(
    ['CREATE TABLE runs (id INTEGER PRIMARY KEY, name TEXT) STRICT'],
    { name: 'test' },
  );

  declaration.apply(kept, { rows: 'keep' });
  declaration.apply(replaced, { rows: 'replace' });

  assert.deepEqual(rows(kept, 'SELECT * FROM runs'), [{ id: 1, name: null }]);
  assert.deepEqual(rows(replaced, 'SELECT * FROM runs'), []);
  assert.equal(declaration.drift(kept).drift, 'fits');
  assert.equal(declaration.drift(replaced).drift, 'fits');
});

test('apply with no rows does not compile, and for a JavaScript caller it throws a TypeError before any change', async () => {
  await using scratch = await new TemporaryFiles().directory('drift-');
  using database = open(join(scratch.path, 'data.sqlite'));
  database.exec(`CREATE TABLE runs (id INTEGER PRIMARY KEY) STRICT;
    INSERT INTO runs VALUES (1)`);
  const before = stored(database);
  const declaration = new SqliteDeclaration(
    ['CREATE TABLE runs (id INTEGER PRIMARY KEY, name TEXT) STRICT'],
    { name: 'test' },
  );

  assert.throws(
    // @ts-expect-error -- rows has no default; this proves the runtime check for JavaScript callers
    () => declaration.apply(database, {}),
    {
      name: 'TypeError',
      message:
        "apply needs rows: 'replace' or 'keep'. It has no default. It got undefined.",
    },
  );

  assert.deepEqual(stored(database), before);
  assert.equal(count(database, 'runs'), 1);
});

test('statements are the statements the caller gave, in order, in a frozen copy', () => {
  const given = [
    'CREATE TABLE runs (id INTEGER PRIMARY KEY)',
    'CREATE INDEX runs_by_id ON runs (id)',
  ];
  const declaration = new SqliteDeclaration(given, { name: 'test' });

  given.push('CREATE TABLE later (id INTEGER)');

  assert.deepEqual(declaration.statements, [
    'CREATE TABLE runs (id INTEGER PRIMARY KEY)',
    'CREATE INDEX runs_by_id ON runs (id)',
  ]);
  assert.throws(
    () =>
      Array.prototype.push.call(
        declaration.statements,
        'CREATE TABLE other (a)',
      ),
    TypeError,
  );
});

test('a declaration that composes two declarations of one object is refused by the constructor with the error of SQLite', () => {
  const store = new SqliteDeclaration(
    ['CREATE TABLE checkpoints (id TEXT PRIMARY KEY)'],
    { name: 'test' },
  );
  const other = new SqliteDeclaration(
    ['CREATE TABLE checkpoints (id INTEGER PRIMARY KEY)'],
    { name: 'test' },
  );

  assert.throws(
    () =>
      new SqliteDeclaration([...store.statements, ...other.statements], {
        name: 'test',
      }),
    { message: 'table checkpoints already exists' },
  );
});

void test.each(
  [
    { given: 'no options', options: undefined },
    { given: 'no name', options: { devDatabase: () => open(':memory:') } },
    { given: 'an empty name', options: { name: '' } },
  ],
  ({ given, options }) =>
    test(`the constructor throws TypeError for a declaration with ${given}`, () => {
      const statements = ['CREATE TABLE runs (id INTEGER PRIMARY KEY)'];

      assert.throws(
        () => {
          // @ts-expect-error -- a JavaScript caller can leave name out.
          return new SqliteDeclaration(statements, options);
        },
        {
          name: 'TypeError',
          message: `A declaration needs a name: '<npm package>/<declaration>'. It got ${String(options && 'name' in options ? options.name : undefined)}.`,
        },
      );
    }),
);

test('apply and check take a name of 1,000 characters, and apply refuses a name that differs in its last letter', () => {
  using database = open(':memory:');
  const statements = ['CREATE TABLE runs (id INTEGER PRIMARY KEY)'];
  const name = 'a'.repeat(1000);
  const declaration = new SqliteDeclaration(statements, { name });
  const other = new SqliteDeclaration(statements, {
    name: `${'a'.repeat(999)}b`,
  });

  declaration.apply(database, { rows: 'keep' });

  declaration.check(database);
  assert.throws(() => other.apply(database, { rows: 'keep' }), {
    name: 'Error',
    message: `An object of the declaration belongs to another declaration: runs (table) belongs to '${name}'.`,
  });
  assert.deepEqual(ledger(database), [
    { kind: 'table', name: 'runs', owner: name },
  ]);
});

// The ledger rows, as the declaration owns them.
function ledger(database: DatabaseSync): Record<string, unknown>[] {
  return database
    .prepare(
      'SELECT kind, name, owner FROM zukhruf_schema_drift ORDER BY kind, name',
    )
    .all()
    .map((row) => ({ ...row }));
}

test('the first apply on a database with no ledger makes the ledger and writes one row for each declared object, owned by the name', async () => {
  await using scratch = await new TemporaryFiles().directory('drift-');
  using database = open(join(scratch.path, 'data.sqlite'));
  const declaration = new SqliteDeclaration(
    [
      'CREATE TABLE runs (id INTEGER PRIMARY KEY, name TEXT)',
      'CREATE INDEX runs_by_name ON runs (name)',
      'CREATE VIEW run_names AS SELECT name FROM runs',
      'CREATE TRIGGER runs_named AFTER INSERT ON runs BEGIN SELECT 1; END',
    ],
    { name: '@zukhruf/runs/sqlite' },
  );

  declaration.apply(database, { rows: 'replace' });

  assert.deepEqual(ledger(database), [
    { kind: 'index', name: 'runs_by_name', owner: '@zukhruf/runs/sqlite' },
    { kind: 'table', name: 'runs', owner: '@zukhruf/runs/sqlite' },
    { kind: 'trigger', name: 'runs_named', owner: '@zukhruf/runs/sqlite' },
    { kind: 'view', name: 'run_names', owner: '@zukhruf/runs/sqlite' },
  ]);
  assert.equal(declaration.drift(database).drift, 'fits');
});

test('apply on a database that an earlier version made claims each object that the declaration names, though nothing drifted, and leaves an object that it does not name with no row', async () => {
  await using scratch = await new TemporaryFiles().directory('drift-');
  using database = open(join(scratch.path, 'data.sqlite'));
  const statements = [
    'CREATE TABLE runs (id INTEGER PRIMARY KEY, name TEXT)',
    'CREATE INDEX runs_by_name ON runs (name)',
  ];
  // The database as a version before the ledger made it.
  for (const statement of statements) database.exec(statement);
  database.exec('CREATE TABLE archive (id INTEGER PRIMARY KEY)');
  database.exec('INSERT INTO runs (name) VALUES (1)');
  const declaration = new SqliteDeclaration(statements, {
    name: '@zukhruf/runs/sqlite',
  });

  declaration.apply(database, { rows: 'keep' });

  assert.deepEqual(ledger(database), [
    { kind: 'index', name: 'runs_by_name', owner: '@zukhruf/runs/sqlite' },
    { kind: 'table', name: 'runs', owner: '@zukhruf/runs/sqlite' },
  ]);
  assert.equal(count(database, 'runs'), 1);
  assert.equal(count(database, 'archive'), 0);
});

test('apply on a database whose ledger already holds the declaration writes nothing, and drift fits', async () => {
  await using scratch = await new TemporaryFiles().directory('drift-');
  using database = open(join(scratch.path, 'data.sqlite'));
  const declaration = new SqliteDeclaration(
    ['CREATE TABLE runs (id INTEGER PRIMARY KEY, name TEXT)'],
    { name: '@zukhruf/runs/sqlite' },
  );
  declaration.apply(database, { rows: 'replace' });
  const applied = database
    .prepare('SELECT applied_at FROM zukhruf_schema_drift')
    .all()
    .map((row) => ({ ...row }));
  const changes = Number(
    database.prepare('SELECT total_changes() AS n').get()?.n,
  );

  declaration.apply(database, { rows: 'keep' });

  assert.equal(
    Number(database.prepare('SELECT total_changes() AS n').get()?.n),
    changes,
  );
  assert.deepEqual(
    database
      .prepare('SELECT applied_at FROM zukhruf_schema_drift')
      .all()
      .map((row) => ({ ...row })),
    applied,
  );
  assert.equal(declaration.drift(database).drift, 'fits');
});

test('two declarations with different names apply to one database, and each owns only its objects', async () => {
  await using scratch = await new TemporaryFiles().directory('drift-');
  using database = open(join(scratch.path, 'data.sqlite'));
  const runs = new SqliteDeclaration(
    ['CREATE TABLE runs (id INTEGER PRIMARY KEY)'],
    { name: '@zukhruf/runs/sqlite' },
  );
  const notes = new SqliteDeclaration(
    ['CREATE TABLE notes (id INTEGER PRIMARY KEY)'],
    { name: '@zukhruf/notes/sqlite' },
  );

  runs.apply(database, { rows: 'replace' });
  notes.apply(database, { rows: 'replace' });

  assert.deepEqual(ledger(database), [
    { kind: 'table', name: 'notes', owner: '@zukhruf/notes/sqlite' },
    { kind: 'table', name: 'runs', owner: '@zukhruf/runs/sqlite' },
  ]);
  assert.equal(runs.drift(database).drift, 'fits');
  assert.equal(notes.drift(database).drift, 'fits');
});

test('the ledger keeps one row for an object whose name changes only in case', async () => {
  await using scratch = await new TemporaryFiles().directory('drift-');
  using database = open(join(scratch.path, 'data.sqlite'));
  new SqliteDeclaration(['CREATE TABLE Runs (id INTEGER PRIMARY KEY)'], {
    name: '@zukhruf/runs/sqlite',
  }).apply(database, { rows: 'replace' });

  new SqliteDeclaration(['CREATE TABLE runs (id INTEGER PRIMARY KEY)'], {
    name: '@zukhruf/runs/sqlite',
  }).apply(database, { rows: 'keep' });

  assert.deepEqual(ledger(database), [
    { kind: 'table', name: 'runs', owner: '@zukhruf/runs/sqlite' },
  ]);
});

test('apply refuses, before any change, a declaration that names an object of another declaration, with the message that names both', async () => {
  await using scratch = await new TemporaryFiles().directory('drift-');
  using database = open(join(scratch.path, 'data.sqlite'));
  new SqliteDeclaration(['CREATE TABLE runs (id INTEGER PRIMARY KEY)'], {
    name: '@zukhruf/runs/sqlite',
  }).apply(database, { rows: 'replace' });
  const other = new SqliteDeclaration(
    [
      'CREATE TABLE notes (id INTEGER PRIMARY KEY)',
      'CREATE TABLE runs (id INTEGER PRIMARY KEY)',
    ],
    { name: '@zukhruf/notes/sqlite' },
  );

  assert.throws(() => other.apply(database, { rows: 'replace' }), {
    name: 'Error',
    message:
      "An object of the declaration belongs to another declaration: runs (table) belongs to '@zukhruf/runs/sqlite'.",
  });
  assert.equal(
    database
      .prepare("SELECT count(*) AS n FROM sqlite_schema WHERE name = 'notes'")
      .get()?.n,
    0,
  );
  assert.deepEqual(ledger(database), [
    { kind: 'table', name: 'runs', owner: '@zukhruf/runs/sqlite' },
  ]);
});

void test.each(
  [
    {
      name: 'a view under the name of its table',
      rows: 'keep',
      owned: 'CREATE TABLE named (id INTEGER)',
      declared: 'CREATE VIEW named AS SELECT 1 AS id',
      held: 'named (table)',
    },
    {
      name: 'a view under the name of its table',
      rows: 'replace',
      owned: 'CREATE TABLE named (id INTEGER)',
      declared: 'CREATE VIEW named AS SELECT 1 AS id',
      held: 'named (table)',
    },
    {
      name: 'an index under the name of its table in another letter case',
      rows: 'replace',
      owned: 'CREATE TABLE named (id INTEGER)',
      declared: 'CREATE INDEX NAMED ON notes (id)',
      held: 'NAMED (table)',
    },
    {
      name: 'a virtual table under the name of its table',
      rows: 'replace',
      owned: 'CREATE TABLE named (id INTEGER)',
      declared: 'CREATE VIRTUAL TABLE named USING fts5(id)',
      held: 'named (table)',
    },
    {
      name: 'a table under the name of its index',
      rows: 'keep',
      owned: 'CREATE INDEX named ON runs (id)',
      declared: 'CREATE TABLE named (id INTEGER)',
      held: 'named (index)',
    },
    {
      name: 'a table under the name of its index',
      rows: 'replace',
      owned: 'CREATE INDEX named ON runs (id)',
      declared: 'CREATE TABLE named (id INTEGER)',
      held: 'named (index)',
    },
    {
      name: 'a table under the name of its view',
      rows: 'keep',
      owned: 'CREATE VIEW named AS SELECT id FROM runs',
      declared: 'CREATE TABLE named (id INTEGER)',
      held: 'named (view)',
    },
    {
      name: 'an index under the name of its view',
      rows: 'keep',
      owned: 'CREATE VIEW named AS SELECT id FROM runs',
      declared: 'CREATE INDEX named ON notes (id)',
      held: 'named (view)',
    },
    {
      name: 'a view under the name of its index',
      rows: 'keep',
      owned: 'CREATE INDEX named ON runs (id)',
      declared: 'CREATE VIEW named AS SELECT 1 AS id',
      held: 'named (index)',
    },
  ] as const,
  ({ name, rows: given, owned, declared, held }) =>
    test(`apply with rows ${given} refuses, before any change, a declaration that gives the name of an object of another declaration to another kind of object, with the message that names the owner: ${name}`, async () => {
      await using scratch = await new TemporaryFiles().directory('drift-');
      using database = open(join(scratch.path, 'data.sqlite'));
      new SqliteDeclaration(['CREATE TABLE runs (id INTEGER)', owned], {
        name: 'first',
      }).apply(database, { rows: 'keep' });
      database.exec('INSERT INTO runs VALUES (1)');
      const before = stored(database);
      const claimed = ledger(database);
      const second = new SqliteDeclaration(
        ['CREATE TABLE notes (id INTEGER)', declared],
        { name: 'second' },
      );

      assert.throws(() => second.apply(database, { rows: given }), {
        name: 'Error',
        message: `An object of the declaration belongs to another declaration: ${held} belongs to 'first'.`,
      });

      assert.deepEqual(stored(database), before);
      assert.deepEqual(ledger(database), claimed);
      assert.deepEqual(rows(database, 'SELECT * FROM runs'), [{ id: 1 }]);
    }),
);

void test.each(
  [
    {
      name: 'a view under the name of its table',
      rows: 'keep',
      owned: 'CREATE TABLE named (id INTEGER)',
      declared: 'CREATE VIEW named AS SELECT 1 AS id',
      held: 'named (table)',
    },
    {
      name: 'a view under the name of its table',
      rows: 'replace',
      owned: 'CREATE TABLE named (id INTEGER)',
      declared: 'CREATE VIEW named AS SELECT 1 AS id',
      held: 'named (table)',
    },
    {
      name: 'a virtual table under the name of its table',
      rows: 'keep',
      owned: 'CREATE TABLE named (id INTEGER)',
      declared: 'CREATE VIRTUAL TABLE named USING fts5(id)',
      held: 'named (table)',
    },
    {
      name: 'a view under the name of its virtual table',
      rows: 'keep',
      owned: 'CREATE VIRTUAL TABLE named USING fts5(id)',
      declared: 'CREATE VIEW named AS SELECT 1 AS id',
      held: 'named (virtual table)',
    },
  ] as const,
  ({ name, rows: given, owned, declared, held }) =>
    test(`apply with rows ${given} refuses a name that a table with rows of another declaration has, with the message that names the owner, and changes nothing: ${name}`, async () => {
      await using scratch = await new TemporaryFiles().directory('drift-');
      using database = open(join(scratch.path, 'data.sqlite'));
      new SqliteDeclaration([owned], { name: 'first' }).apply(database, {
        rows: 'keep',
      });
      database.exec('INSERT INTO named VALUES (1)');
      const before = stored(database);
      const claimed = ledger(database);
      const kept = rows(database, 'SELECT * FROM named');
      const second = new SqliteDeclaration([declared], { name: 'second' });

      assert.throws(() => second.apply(database, { rows: given }), {
        name: 'Error',
        message: `An object of the declaration belongs to another declaration: ${held} belongs to 'first'.`,
      });

      assert.deepEqual(stored(database), before);
      assert.deepEqual(ledger(database), claimed);
      assert.equal(kept.length, 1);
      assert.deepEqual(rows(database, 'SELECT * FROM named'), kept);
    }),
);

test('apply refuses a view under the name of a table of another declaration, also when a person dropped the table', async () => {
  await using scratch = await new TemporaryFiles().directory('drift-');
  using database = open(join(scratch.path, 'data.sqlite'));
  new SqliteDeclaration(['CREATE TABLE named (id INTEGER)'], {
    name: 'first',
  }).apply(database, { rows: 'keep' });
  database.exec('DROP TABLE named');
  const second = new SqliteDeclaration(
    ['CREATE VIEW named AS SELECT 1 AS id'],
    { name: 'second' },
  );

  assert.throws(() => second.apply(database, { rows: 'keep' }), {
    message:
      "An object of the declaration belongs to another declaration: named (table) belongs to 'first'.",
  });

  assert.deepEqual(stored(database), [ledgerTable]);
});

test('apply gives a ledger row the declared kind, when a person made the declared view in place of the table', async () => {
  await using scratch = await new TemporaryFiles().directory('drift-');
  using database = open(join(scratch.path, 'data.sqlite'));
  new SqliteDeclaration(['CREATE TABLE named (id INTEGER)'], {
    name: 'test',
  }).apply(database, { rows: 'keep' });
  const view = 'CREATE VIEW named AS SELECT 1 AS id';
  database.exec(`DROP TABLE named; ${view}`);

  new SqliteDeclaration([view], { name: 'test' }).apply(database, {
    rows: 'keep',
  });

  assert.deepEqual(ledger(database), [
    { kind: 'view', name: 'named', owner: 'test' },
  ]);
});

test('with rows keep, apply refuses a removed table with rows, also when the declaration still names a trigger of its name', async () => {
  await using scratch = await new TemporaryFiles().directory('drift-');
  using database = open(join(scratch.path, 'data.sqlite'));
  const runs = 'CREATE TABLE runs (id INTEGER)';
  const trigger =
    'CREATE TRIGGER named AFTER INSERT ON runs BEGIN SELECT 1; END';
  new SqliteDeclaration([runs, 'CREATE TABLE named (id INTEGER)', trigger], {
    name: 'test',
  }).apply(database, { rows: 'keep' });
  database.exec('INSERT INTO named VALUES (1)');
  const declaration = new SqliteDeclaration([runs, trigger], { name: 'test' });

  assert.throws(
    () => declaration.apply(database, { rows: 'keep' }),
    (error) => {
      assert.ok(error instanceof SchemaDriftError);
      assert.deepEqual(error.objects, [
        { name: 'named', kind: 'table', drift: 'removed', rows: 1 },
      ]);
      return true;
    },
  );

  assert.deepEqual(rows(database, 'SELECT * FROM named'), [{ id: 1 }]);
});

test('a trigger can have the name of a table of another declaration, and the table keeps its rows', async () => {
  await using scratch = await new TemporaryFiles().directory('drift-');
  using database = open(join(scratch.path, 'data.sqlite'));
  const first = new SqliteDeclaration(['CREATE TABLE named (id INTEGER)'], {
    name: 'first',
  });
  first.apply(database, { rows: 'keep' });
  database.exec('INSERT INTO named VALUES (1)');
  const second = new SqliteDeclaration(
    [
      'CREATE TABLE notes (id INTEGER)',
      'CREATE TRIGGER named AFTER INSERT ON notes BEGIN SELECT 1; END',
    ],
    { name: 'second' },
  );

  second.apply(database, { rows: 'keep' });
  first.apply(database, { rows: 'keep' });

  assert.equal(first.drift(database).drift, 'fits');
  assert.equal(second.drift(database).drift, 'fits');
  assert.deepEqual(rows(database, 'SELECT * FROM named'), [{ id: 1 }]);
});

// An older version let a second declaration take the name of an object of
// another kind, and left the ledger rows of both.
void test.each(['keep', 'replace'] as const, (given) =>
  test(`in a ledger that names two owners for one name, the owner of the stored kind holds it, and apply with rows ${given} of the other one keeps its rows`, async () => {
    await using scratch = await new TemporaryFiles().directory('drift-');
    using database = open(join(scratch.path, 'data.sqlite'));
    const runs = 'CREATE TABLE runs (id INTEGER)';
    const first = new SqliteDeclaration(
      [runs, 'CREATE INDEX named ON runs (id)'],
      { name: 'first' },
    );
    first.apply(database, { rows: 'keep' });
    database.exec(`DROP INDEX named;
      CREATE TABLE named (id INTEGER);
      INSERT INTO named VALUES (1), (2);
      INSERT INTO zukhruf_schema_drift (name, kind, owner) VALUES ('named', 'table', 'second')`);
    const second = new SqliteDeclaration(['CREATE TABLE named (id INTEGER)'], {
      name: 'second',
    });

    second.apply(database, { rows: given });
    assert.throws(() => first.apply(database, { rows: given }), {
      name: 'Error',
      message:
        "An object of the declaration belongs to another declaration: named (table) belongs to 'second'.",
    });
    new SqliteDeclaration([runs], { name: 'first' }).apply(database, {
      rows: given,
    });

    assert.deepEqual(rows(database, 'SELECT * FROM named'), [
      { id: 1 },
      { id: 2 },
    ]);
    assert.deepEqual(ledger(database), [
      { kind: 'table', name: 'named', owner: 'second' },
      { kind: 'table', name: 'runs', owner: 'first' },
    ]);
  }),
);

test('a declaration that composes another one owns its objects: the component check passes, and its own apply is refused', async () => {
  await using scratch = await new TemporaryFiles().directory('drift-');
  using database = open(join(scratch.path, 'data.sqlite'));
  const runs = new SqliteDeclaration(
    ['CREATE TABLE runs (id INTEGER PRIMARY KEY)'],
    { name: '@zukhruf/runs/sqlite' },
  );
  new SqliteDeclaration(
    [...runs.statements, 'CREATE TABLE notes (id INTEGER PRIMARY KEY)'],
    { name: '@zukhruf/warehouse/sqlite' },
  ).apply(database, { rows: 'replace' });

  runs.check(database);

  assert.throws(() => runs.apply(database, { rows: 'keep' }), {
    message:
      "An object of the declaration belongs to another declaration: runs (table) belongs to '@zukhruf/warehouse/sqlite'.",
  });
});

test('apply with rows keep drops each object that the declaration no longer names: a trigger, a view, an index and an empty table, and deletes their rows', async () => {
  await using scratch = await new TemporaryFiles().directory('drift-');
  using database = open(join(scratch.path, 'data.sqlite'));
  const runs = 'CREATE TABLE runs (id INTEGER PRIMARY KEY, name TEXT)';
  new SqliteDeclaration(
    [
      runs,
      'CREATE INDEX runs_by_name ON runs (name)',
      'CREATE TABLE archive (id INTEGER PRIMARY KEY)',
      'CREATE VIEW run_names AS SELECT name FROM runs',
      'CREATE TRIGGER runs_named AFTER INSERT ON runs BEGIN SELECT 1; END',
    ],
    { name: '@zukhruf/runs/sqlite' },
  ).apply(database, { rows: 'replace' });
  database.exec("INSERT INTO runs (name) VALUES ('a')");
  const declaration = new SqliteDeclaration([runs], {
    name: '@zukhruf/runs/sqlite',
  });

  declaration.apply(database, { rows: 'keep' });

  assert.deepEqual(
    stored(database).map(({ type, name }) => ({ type, name })),
    [
      { type: 'table', name: 'runs' },
      { type: 'table', name: 'zukhruf_schema_drift' },
    ],
  );
  assert.equal(count(database, 'runs'), 1);
  assert.deepEqual(ledger(database), [
    { kind: 'table', name: 'runs', owner: '@zukhruf/runs/sqlite' },
  ]);
  assert.equal(declaration.drift(database).drift, 'fits');
});

test('apply with rows keep refuses a table that the declaration no longer names and that has rows, with SchemaDriftError naming its rows, and changes nothing', async () => {
  await using scratch = await new TemporaryFiles().directory('drift-');
  using database = open(join(scratch.path, 'data.sqlite'));
  const runs = 'CREATE TABLE runs (id INTEGER PRIMARY KEY)';
  new SqliteDeclaration(
    [
      runs,
      'CREATE TABLE archive (id INTEGER PRIMARY KEY)',
      'CREATE VIEW archived AS SELECT id FROM archive',
    ],
    { name: '@zukhruf/runs/sqlite' },
  ).apply(database, { rows: 'replace' });
  database.exec('INSERT INTO archive (id) VALUES (1), (2)');
  const before = stored(database);

  assert.throws(
    () =>
      new SqliteDeclaration([runs], { name: '@zukhruf/runs/sqlite' }).apply(
        database,
        { rows: 'keep' },
      ),
    (error) => {
      assert.ok(error instanceof SchemaDriftError);
      assert.deepEqual(error.objects, [
        { name: 'archive', kind: 'table', drift: 'removed', rows: 2 },
      ]);
      return true;
    },
  );
  assert.deepEqual(stored(database), before);
  assert.equal(count(database, 'archive'), 2);
});

test('apply with rows replace drops a removed table with its rows', async () => {
  await using scratch = await new TemporaryFiles().directory('drift-');
  using database = open(join(scratch.path, 'data.sqlite'));
  const runs = 'CREATE TABLE runs (id INTEGER PRIMARY KEY)';
  new SqliteDeclaration(
    [runs, 'CREATE TABLE archive (id INTEGER PRIMARY KEY)'],
    {
      name: '@zukhruf/runs/sqlite',
    },
  ).apply(database, { rows: 'replace' });
  database.exec('INSERT INTO archive (id) VALUES (1)');

  new SqliteDeclaration([runs], { name: '@zukhruf/runs/sqlite' }).apply(
    database,
    { rows: 'replace' },
  );

  assert.equal(
    database
      .prepare("SELECT count(*) AS n FROM sqlite_schema WHERE name = 'archive'")
      .get()?.n,
    0,
  );
  assert.deepEqual(ledger(database), [
    { kind: 'table', name: 'runs', owner: '@zukhruf/runs/sqlite' },
  ]);
});

test('apply never drops an object that another name owns, nor one that no ledger row names', async () => {
  await using scratch = await new TemporaryFiles().directory('drift-');
  using database = open(join(scratch.path, 'data.sqlite'));
  new SqliteDeclaration(['CREATE TABLE notes (id INTEGER PRIMARY KEY)'], {
    name: '@zukhruf/notes/sqlite',
  }).apply(database, { rows: 'replace' });
  database.exec('CREATE TABLE host_table (id INTEGER PRIMARY KEY)');

  new SqliteDeclaration(['CREATE TABLE runs (id INTEGER PRIMARY KEY)'], {
    name: '@zukhruf/runs/sqlite',
  }).apply(database, { rows: 'replace' });

  assert.deepEqual(
    stored(database).map(({ name }) => name),
    ['host_table', 'notes', 'runs', 'zukhruf_schema_drift'],
  );
});

test('apply refuses to drop a table that a table it keeps still references, and changes nothing', async () => {
  await using scratch = await new TemporaryFiles().directory('drift-');
  using database = open(join(scratch.path, 'data.sqlite'));
  const runs =
    'CREATE TABLE runs (id INTEGER PRIMARY KEY, kind INTEGER REFERENCES kinds (id) ON DELETE CASCADE)';
  new SqliteDeclaration(['CREATE TABLE kinds (id INTEGER PRIMARY KEY)', runs], {
    name: '@zukhruf/runs/sqlite',
  }).apply(database, { rows: 'replace' });
  database.exec('INSERT INTO runs (id, kind) VALUES (1, NULL)');
  const before = stored(database);

  assert.throws(
    () =>
      new SqliteDeclaration([runs], { name: '@zukhruf/runs/sqlite' }).apply(
        database,
        { rows: 'keep' },
      ),
    {
      message: 'runs references kinds, which the declaration no longer names.',
    },
  );
  assert.deepEqual(stored(database), before);
  assert.equal(count(database, 'runs'), 1);
});

test('apply refuses a removal that breaks a view that the host made, and changes nothing', async () => {
  await using scratch = await new TemporaryFiles().directory('drift-');
  using database = open(join(scratch.path, 'data.sqlite'));
  const runs = 'CREATE TABLE runs (id INTEGER PRIMARY KEY)';
  new SqliteDeclaration(
    [runs, 'CREATE TABLE archive (id INTEGER PRIMARY KEY)'],
    {
      name: '@zukhruf/runs/sqlite',
    },
  ).apply(database, { rows: 'replace' });
  database.exec('CREATE VIEW host_archive AS SELECT id FROM archive');
  const before = stored(database);

  assert.throws(
    () =>
      new SqliteDeclaration([runs], { name: '@zukhruf/runs/sqlite' }).apply(
        database,
        { rows: 'keep' },
      ),
    { message: 'The removal of archive breaks the view host_archive.' },
  );
  assert.deepEqual(stored(database), before);
});

test('apply refuses a removal that breaks the writes of a table whose trigger reads the removed table', async () => {
  await using scratch = await new TemporaryFiles().directory('drift-');
  using database = open(join(scratch.path, 'data.sqlite'));
  const runs = 'CREATE TABLE runs (id INTEGER PRIMARY KEY)';
  new SqliteDeclaration(
    [runs, 'CREATE TABLE archive (id INTEGER PRIMARY KEY)'],
    {
      name: '@zukhruf/runs/sqlite',
    },
  ).apply(database, { rows: 'replace' });
  database.exec(
    'CREATE TABLE host_log (id INTEGER PRIMARY KEY); CREATE TRIGGER host_logged AFTER INSERT ON host_log BEGIN INSERT INTO archive (id) VALUES (new.id); END',
  );
  const before = stored(database);

  assert.throws(
    () =>
      new SqliteDeclaration([runs], { name: '@zukhruf/runs/sqlite' }).apply(
        database,
        { rows: 'keep' },
      ),
    /no such table: main\.archive/,
  );
  assert.deepEqual(stored(database), before);
});

test('a table that becomes a view under one name is stale, not removed, and its ledger row takes the new kind', async () => {
  await using scratch = await new TemporaryFiles().directory('drift-');
  using database = open(join(scratch.path, 'data.sqlite'));
  const runs = 'CREATE TABLE runs (id INTEGER PRIMARY KEY)';
  new SqliteDeclaration([runs, 'CREATE TABLE names (name TEXT)'], {
    name: '@zukhruf/runs/sqlite',
  }).apply(database, { rows: 'replace' });
  const declaration = new SqliteDeclaration(
    [runs, 'CREATE VIEW names AS SELECT id AS name FROM runs'],
    { name: '@zukhruf/runs/sqlite' },
  );

  assert.deepEqual(declaration.drift(database).objects, [
    { name: 'names', kind: 'view', drift: 'stale' },
  ]);
  declaration.apply(database, { rows: 'replace' });

  assert.equal(declaration.drift(database).drift, 'fits');
  assert.deepEqual(ledger(database), [
    { kind: 'table', name: 'runs', owner: '@zukhruf/runs/sqlite' },
    { kind: 'view', name: 'names', owner: '@zukhruf/runs/sqlite' },
  ]);
});

test('drift lists an object that the name owns and no longer names as a leftover, its drift stays fits, and check passes', async () => {
  await using scratch = await new TemporaryFiles().directory('drift-');
  using database = open(join(scratch.path, 'data.sqlite'));
  const runs = 'CREATE TABLE runs (id INTEGER PRIMARY KEY, name TEXT)';
  new SqliteDeclaration(
    [
      runs,
      'CREATE INDEX runs_by_name ON runs (name)',
      'CREATE TABLE archive (id INTEGER PRIMARY KEY)',
    ],
    { name: '@zukhruf/runs/sqlite' },
  ).apply(database, { rows: 'replace' });
  const declaration = new SqliteDeclaration([runs], {
    name: '@zukhruf/runs/sqlite',
  });

  assert.deepEqual(declaration.drift(database), {
    drift: 'fits',
    objects: [],
    leftovers: [
      { name: 'runs_by_name', kind: 'index' },
      { name: 'archive', kind: 'table' },
    ],
  });
  declaration.check(database);
});

test('drift reads a database with no ledger and lists no leftover', async () => {
  await using scratch = await new TemporaryFiles().directory('drift-');
  using database = open(join(scratch.path, 'data.sqlite'));
  database.exec('CREATE TABLE runs (id INTEGER PRIMARY KEY)');

  assert.deepEqual(
    new SqliteDeclaration(['CREATE TABLE runs (id INTEGER PRIMARY KEY)'], {
      name: '@zukhruf/runs/sqlite',
    }).drift(database),
    { drift: 'fits', objects: [], leftovers: [] },
  );
});

test('drift lists no leftover for a ledger row whose object the database no longer stores', async () => {
  await using scratch = await new TemporaryFiles().directory('drift-');
  using database = open(join(scratch.path, 'data.sqlite'));
  const runs = 'CREATE TABLE runs (id INTEGER PRIMARY KEY, name TEXT)';
  new SqliteDeclaration(
    [
      runs,
      'CREATE INDEX runs_by_name ON runs (name)',
      'CREATE TABLE archive (id INTEGER PRIMARY KEY)',
    ],
    { name: '@zukhruf/runs/sqlite' },
  ).apply(database, { rows: 'replace' });
  database.exec('DROP TABLE archive');

  assert.deepEqual(
    new SqliteDeclaration([runs], { name: '@zukhruf/runs/sqlite' }).drift(
      database,
    ).leftovers,
    [{ name: 'runs_by_name', kind: 'index' }],
  );
});

// The objects of the temp schema, which belong to the host's connection.
function temporary(database: DatabaseSync): Record<string, unknown>[] {
  return rows(
    database,
    "SELECT type, name, sql FROM temp.sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY name",
  );
}

test('with rows keep, an AUTOINCREMENT table keeps its counter beside a TEMP table with AUTOINCREMENT', async () => {
  await using scratch = await new TemporaryFiles().directory('drift-');
  using database = open(join(scratch.path, 'data.sqlite'));
  database.exec(`CREATE TABLE jobs (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT) STRICT;
    INSERT INTO jobs (name) VALUES ('a'), ('b');
    DELETE FROM jobs WHERE id = 2;
    CREATE TEMP TABLE host (id INTEGER PRIMARY KEY AUTOINCREMENT)`);
  const declaration = new SqliteDeclaration(
    [
      'CREATE TABLE jobs (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, at TEXT) STRICT',
    ],
    { name: 'test' },
  );

  declaration.apply(database, { rows: 'keep' });
  database.exec("INSERT INTO jobs (name) VALUES ('c')");

  assert.deepEqual(rows(database, 'SELECT id, name FROM jobs ORDER BY id'), [
    { id: 1, name: 'a' },
    { id: 3, name: 'c' },
  ]);
});

void test.each(
  [
    'CREATE TEMP TABLE jobs (id INTEGER PRIMARY KEY, note TEXT)',
    'CREATE TEMP TABLE jobs (id INTEGER PRIMARY KEY, note TEXT) WITHOUT ROWID',
  ],
  (host) =>
    test(`with rows keep, a stale table is rebuilt with its rows and rowids, and a TEMP table of its name stays as it was: ${host}`, async () => {
      await using scratch = await new TemporaryFiles().directory('drift-');
      using database = open(join(scratch.path, 'data.sqlite'));
      database.exec(`CREATE TABLE jobs (name TEXT) STRICT;
      INSERT INTO jobs (rowid, name) VALUES (5, 'a');
      ${host};
      INSERT INTO temp.jobs VALUES (9, 'mine')`);
      const before = temporary(database);
      const declaration = new SqliteDeclaration(
        ['CREATE TABLE jobs (name TEXT, at TEXT) STRICT'],
        { name: 'test' },
      );

      declaration.apply(database, { rows: 'keep' });

      assert.equal(declaration.drift(database).drift, 'fits');
      assert.deepEqual(
        rows(database, 'SELECT rowid AS id, name, at FROM main.jobs'),
        [{ id: 5, name: 'a', at: null }],
      );
      assert.deepEqual(temporary(database), before);
      assert.deepEqual(rows(database, 'SELECT id, note FROM temp.jobs'), [
        { id: 9, note: 'mine' },
      ]);
    }),
);

test('with rows replace, a stale table is replaced, and a TEMP table of its name keeps its rows', async () => {
  await using scratch = await new TemporaryFiles().directory('drift-');
  using database = open(join(scratch.path, 'data.sqlite'));
  database.exec(`CREATE TABLE jobs (name TEXT) STRICT;
    CREATE TEMP TABLE jobs (note TEXT);
    INSERT INTO temp.jobs VALUES ('mine')`);
  const declaration = new SqliteDeclaration(
    ['CREATE TABLE jobs (name TEXT, at TEXT) STRICT'],
    { name: 'test' },
  );

  declaration.apply(database, { rows: 'replace' });

  assert.equal(declaration.drift(database).drift, 'fits');
  assert.deepEqual(rows(database, 'SELECT note FROM temp.jobs'), [
    { note: 'mine' },
  ]);
});

void test.each(
  [
    {
      name: 'a missing index beside a TEMP table of the name of its table',
      older: '',
      host: 'CREATE TEMP TABLE jobs (name TEXT, at TEXT)',
      newer: 'CREATE UNIQUE INDEX found ON jobs (at)',
    },
    {
      name: 'a missing trigger beside a TEMP table of the name of its table',
      older: '',
      host: 'CREATE TEMP TABLE jobs (name TEXT, at TEXT)',
      newer: 'CREATE TRIGGER found AFTER INSERT ON jobs BEGIN SELECT 1; END',
    },
    {
      name: 'a stale index beside a TEMP index of its name',
      older: 'CREATE INDEX found ON jobs (name)',
      host: 'CREATE TEMP TABLE host (id); CREATE INDEX temp.found ON host (id)',
      newer: 'CREATE INDEX found ON jobs (at)',
    },
    {
      name: 'a stale view beside a TEMP view of its name',
      older: 'CREATE VIEW found AS SELECT name FROM jobs',
      host: 'CREATE TEMP VIEW found AS SELECT 1 AS one',
      newer: 'CREATE VIEW found AS SELECT at FROM jobs',
    },
    {
      name: 'a stale trigger beside a TEMP trigger of its name',
      older: 'CREATE TRIGGER found AFTER INSERT ON jobs BEGIN SELECT 1; END',
      host: 'CREATE TEMP TABLE host (id); CREATE TEMP TRIGGER found AFTER INSERT ON host BEGIN SELECT 2; END',
      newer: 'CREATE TRIGGER found AFTER INSERT ON jobs BEGIN SELECT 3; END',
    },
  ],
  ({ name, older, host, newer }) =>
    test(`apply makes ${name} as declared, and the TEMP objects stay`, async () => {
      await using scratch = await new TemporaryFiles().directory('drift-');
      using database = open(join(scratch.path, 'data.sqlite'));
      const jobs = 'CREATE TABLE jobs (name TEXT, at TEXT)';
      database.exec(`${jobs}; ${older}; ${host}`);
      const before = temporary(database);
      const declaration = new SqliteDeclaration([jobs, newer], {
        name: 'test',
      });

      declaration.apply(database, { rows: 'keep' });

      assert.equal(declaration.drift(database).drift, 'fits');
      assert.deepEqual(temporary(database), before);
    }),
);

test('apply reads and writes the ledger of the database beside a TEMP table of its name', async () => {
  await using scratch = await new TemporaryFiles().directory('drift-');
  using database = open(join(scratch.path, 'data.sqlite'));
  const jobs = 'CREATE TABLE jobs (name TEXT)';
  new SqliteDeclaration([jobs, 'CREATE VIEW named AS SELECT name FROM jobs'], {
    name: 'test',
  }).apply(database, { rows: 'keep' });
  database.exec(
    ledgerTable.sql.replace('CREATE TABLE', () => 'CREATE TEMP TABLE'),
  );
  const notes = 'CREATE TABLE notes (body TEXT)';

  new SqliteDeclaration([jobs, notes], { name: 'test' }).apply(database, {
    rows: 'keep',
  });

  assert.deepEqual(
    rows(
      database,
      'SELECT kind, name, owner FROM main.zukhruf_schema_drift ORDER BY name',
    ),
    [
      { kind: 'table', name: 'jobs', owner: 'test' },
      { kind: 'table', name: 'notes', owner: 'test' },
    ],
  );
  assert.deepEqual(
    stored(database).map(({ name }) => name),
    ['jobs', 'notes', 'zukhruf_schema_drift'],
  );
  assert.equal(count(database, 'temp.zukhruf_schema_drift'), 0);
  assert.throws(
    () =>
      new SqliteDeclaration([notes], { name: 'other' }).apply(database, {
        rows: 'keep',
      }),
    /notes/,
  );
});

test('with rows keep, a rebuilt table keeps the rows of its child beside a TEMP table of the name of the child', async () => {
  await using scratch = await new TemporaryFiles().directory('drift-');
  using database = open(join(scratch.path, 'data.sqlite'));
  database.exec(`CREATE TABLE parents (id INTEGER PRIMARY KEY);
    CREATE TABLE children (parent INTEGER REFERENCES parents (id) ON DELETE CASCADE);
    INSERT INTO parents VALUES (1);
    INSERT INTO children VALUES (1);
    CREATE TEMP TABLE children (id INTEGER)`);
  const declaration = new SqliteDeclaration(
    ['CREATE TABLE parents (id INTEGER PRIMARY KEY, at TEXT)'],
    { name: 'test' },
  );

  declaration.apply(database, { rows: 'keep' });

  assert.equal(declaration.drift(database).drift, 'fits');
  assert.deepEqual(rows(database, 'SELECT parent FROM main.children'), [
    { parent: 1 },
  ]);
});

test('with rows replace, removed tables go in the order of their foreign keys beside a TEMP table of the name of the child', async () => {
  await using scratch = await new TemporaryFiles().directory('drift-');
  using database = open(join(scratch.path, 'data.sqlite'));
  const jobs = 'CREATE TABLE jobs (name TEXT)';
  new SqliteDeclaration(
    [
      jobs,
      'CREATE TABLE authors (id INTEGER PRIMARY KEY)',
      'CREATE TABLE books (author INTEGER REFERENCES authors (id))',
    ],
    { name: 'test' },
  ).apply(database, { rows: 'keep' });
  database.exec(`INSERT INTO authors VALUES (1);
    INSERT INTO books VALUES (1);
    CREATE TEMP TABLE books (id INTEGER)`);

  new SqliteDeclaration([jobs], { name: 'test' }).apply(database, {
    rows: 'replace',
  });

  assert.deepEqual(
    stored(database).map(({ name }) => name),
    ['jobs', 'zukhruf_schema_drift'],
  );
  assert.deepEqual(
    temporary(database).map(({ name }) => name),
    ['books'],
  );
});

void test.each(
  [
    {
      name: 'a removed table that has rows, beside an empty TEMP table of its name',
      older: 'CREATE TABLE archive (id INTEGER PRIMARY KEY)',
      host: 'INSERT INTO archive VALUES (1); CREATE TEMP TABLE archive (id)',
      message: /archive \(table\) is removed and has 1 rows/,
    },
    {
      name: 'a removed table that another table references, beside a TEMP table of the name of that table',
      older: 'CREATE TABLE archive (id INTEGER PRIMARY KEY)',
      host: 'CREATE TABLE host (id REFERENCES archive (id)); CREATE TEMP TABLE host (id)',
      message: /host references archive/,
    },
    {
      name: 'a removed table that a view reads, beside a TEMP view of the name of that view',
      older: 'CREATE TABLE archive (id INTEGER PRIMARY KEY)',
      host: 'CREATE VIEW host AS SELECT id FROM archive; CREATE TEMP VIEW host AS SELECT 1 AS one',
      message: /The removal of archive breaks the view host/,
    },
    {
      name: 'a rebuild that breaks a view, beside a TEMP view of its name that works',
      older: 'CREATE TABLE jobs (name TEXT, at TEXT)',
      host: 'CREATE VIEW host AS SELECT at FROM jobs; CREATE TEMP VIEW host AS SELECT 1 AS one',
      message: /The rebuild breaks the view host/,
    },
    {
      name: 'a rebuild that breaks a view, beside a TEMP view of its name that was broken before',
      older: 'CREATE TABLE jobs (name TEXT, at TEXT)',
      host: 'CREATE VIEW host AS SELECT at FROM jobs; CREATE TEMP VIEW host AS SELECT id FROM absent',
      message: /The rebuild breaks the view host/,
    },
    {
      name: 'a rebuild that breaks the trigger of another table, beside a TEMP table of the name of that table',
      older: 'CREATE TABLE jobs (name TEXT, at TEXT)',
      host: 'CREATE TABLE host (id); CREATE TRIGGER logged AFTER INSERT ON host BEGIN SELECT at FROM jobs; END; CREATE TEMP TABLE host (id)',
      message: /no such column: at/,
    },
  ],
  ({ name, older, host, message }) =>
    test(`with rows keep, apply refuses ${name}, and changes nothing`, async () => {
      await using scratch = await new TemporaryFiles().directory('drift-');
      using database = open(join(scratch.path, 'data.sqlite'));
      new SqliteDeclaration([older], { name: 'test' }).apply(database, {
        rows: 'keep',
      });
      database.exec(host);
      const before = [stored(database), temporary(database)];
      const declaration = new SqliteDeclaration(
        ['CREATE TABLE jobs (name TEXT)'],
        { name: 'test' },
      );

      assert.throws(() => {
        declaration.apply(database, { rows: 'keep' });
      }, message);
      assert.deepEqual([stored(database), temporary(database)], before);
    }),
);

void test.each(
  [
    {
      name: 'a trigger, beside a TEMP table of the name of the table',
      made: 'CREATE TRIGGER found AFTER INSERT ON jobs BEGIN SELECT 1; END',
      host: 'CREATE TEMP TABLE jobs (id)',
    },
    {
      name: 'a trigger, beside a TEMP view of the name of the table',
      made: 'CREATE TRIGGER found AFTER INSERT ON jobs BEGIN SELECT 1; END',
      host: 'CREATE TEMP VIEW jobs AS SELECT 1 AS id',
    },
    {
      name: 'a trigger ON the name of the table in another letter case, beside a TEMP table of that name',
      made: 'CREATE TRIGGER found AFTER INSERT ON JOBS BEGIN SELECT 1; END',
      host: 'CREATE TEMP TABLE jobs (id)',
    },
    {
      name: 'an index, beside a TEMP table of the name of the table',
      made: 'CREATE INDEX found ON jobs (name)',
      host: 'CREATE TEMP TABLE jobs (id)',
    },
    {
      name: 'an index, beside a TEMP view of the name of the table',
      made: 'CREATE INDEX found ON jobs (name)',
      host: 'CREATE TEMP VIEW jobs AS SELECT 1 AS id',
    },
    {
      name: 'a partial index whose WHERE names the table',
      made: 'CREATE INDEX found ON jobs (name) WHERE jobs.name IS NOT NULL',
      host: '',
    },
  ],
  ({ name, made, host }) =>
    test(`with rows keep, a stale table is rebuilt with its rows and with ${name}`, async () => {
      await using scratch = await new TemporaryFiles().directory('drift-');
      using database = open(join(scratch.path, 'data.sqlite'));
      database.exec(`CREATE TABLE jobs (name TEXT UNIQUE);
        INSERT INTO jobs VALUES ('a');
        ${made};
        ${host}`);
      const before = temporary(database);
      const declaration = new SqliteDeclaration(
        ['CREATE TABLE jobs (name TEXT UNIQUE, at TEXT)', made],
        { name: 'test' },
      );

      declaration.apply(database, { rows: 'keep' });

      assert.equal(declaration.drift(database).drift, 'fits');
      assert.deepEqual(rows(database, 'SELECT name, at FROM main.jobs'), [
        { name: 'a', at: null },
      ]);
      assert.deepEqual(temporary(database), before);
    }),
);

test('with rows keep, two stale tables with a trigger each are rebuilt beside a TEMP view of the name of the second', async () => {
  await using scratch = await new TemporaryFiles().directory('drift-');
  using database = open(join(scratch.path, 'data.sqlite'));
  const triggers = [
    'CREATE TRIGGER jobs_added AFTER INSERT ON jobs BEGIN SELECT 1; END',
    'CREATE TRIGGER notes_added AFTER INSERT ON notes BEGIN SELECT 1; END',
  ];
  database.exec(`CREATE TABLE jobs (name TEXT);
    CREATE TABLE notes (body TEXT);
    INSERT INTO notes VALUES ('a');
    ${triggers.join(';')};
    CREATE TEMP VIEW notes AS SELECT 1 AS id`);
  const declaration = new SqliteDeclaration(
    [
      'CREATE TABLE jobs (name TEXT, at TEXT)',
      'CREATE TABLE notes (body TEXT, at TEXT)',
      ...triggers,
    ],
    { name: 'test' },
  );

  declaration.apply(database, { rows: 'keep' });

  assert.equal(declaration.drift(database).drift, 'fits');
  assert.deepEqual(rows(database, 'SELECT body, at FROM main.notes'), [
    { body: 'a', at: null },
  ]);
});
