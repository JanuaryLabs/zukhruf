import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';
import { waitFor } from '@zukhruf/testing/async';
import { SqlServer, type SqlServerDatabase } from '@zukhruf/testing/sqlserver';

import { SchemaDriftError } from '../index.ts';
import { SqlServerDeclaration, type SqlServerSession } from '../sqlserver.ts';

type Pool = Awaited<ReturnType<SqlServerDatabase['pool']>>;

// The session a host writes over mssql: queries on the pool, and a
// transaction of the pool. With XACT_ABORT on, an error rolls the
// transaction back in the server, and mssql then refuses a second rollback.
const session = (pool: Pool): SqlServerSession => ({
  query: async (sql, parameters) => {
    const request = pool.request();
    for (const [name, value] of Object.entries(parameters))
      request.input(name, value);
    return (await request.query(sql)).recordset ?? [];
  },
  transaction: async (work) => {
    const transaction = pool.transaction();
    let aborted = false;
    transaction.on('rollback', (byServer: boolean) => {
      aborted = byServer;
    });
    await transaction.begin();
    try {
      const inner: SqlServerSession = {
        query: async (sql, parameters) => {
          const request = transaction.request();
          for (const [name, value] of Object.entries(parameters))
            request.input(name, value);
          return (await request.query(sql)).recordset ?? [];
        },
        transaction: async (nested) => nested(inner),
      };
      await work(inner);
      await transaction.commit();
    } catch (error) {
      if (!aborted) await transaction.rollback();
      throw error;
    }
  },
});

const database = () => new SqlServer({ environment: process.env }).database();

async function rows(pool: Pool, sql: string): Promise<unknown[]> {
  return (await pool.request().query(sql)).recordset ?? [];
}

test('a new database stores none of a declaration, and apply makes each object and its ledger row in the ledger schema', async () => {
  await using db = await database();
  const pool = await db.pool();
  const declaration = new SqlServerDeclaration(
    [
      'CREATE SCHEMA app',
      'CREATE TABLE app.runs (id bigint IDENTITY PRIMARY KEY, name nvarchar(100) NOT NULL)',
      'CREATE UNIQUE NONCLUSTERED INDEX runs_by_name ON app.runs (name)',
      'CREATE OR ALTER VIEW app.run_names AS SELECT name FROM app.runs',
      'CREATE SEQUENCE app.numbers AS bigint START WITH 1',
      'CREATE FUNCTION app.next_number() RETURNS bigint AS BEGIN RETURN 1; END',
      'CREATE PROC app.forget AS BEGIN SET NOCOUNT ON; DELETE FROM app.runs; END;',
      'CREATE SCHEMA [App Data]',
      'CREATE TABLE [App Data]."Mixed" (a int)',
    ],
    { name: 'test', ledgerSchema: 'app' },
  );

  const before = await declaration.drift(session(pool));
  await declaration.apply(session(pool), { rows: 'replace' });

  assert.deepEqual(before, {
    drift: 'missing',
    objects: [
      { name: 'app', kind: 'schema', drift: 'missing' },
      { name: 'app.runs', kind: 'table', drift: 'missing' },
      { name: 'app.runs.runs_by_name', kind: 'index', drift: 'missing' },
      { name: 'app.run_names', kind: 'view', drift: 'missing' },
      { name: 'app.numbers', kind: 'sequence', drift: 'missing' },
      { name: 'app.next_number', kind: 'function', drift: 'missing' },
      { name: 'app.forget', kind: 'procedure', drift: 'missing' },
      { name: 'App Data', kind: 'schema', drift: 'missing' },
      { name: 'App Data.Mixed', kind: 'table', drift: 'missing' },
    ],
    leftovers: [],
  });
  assert.deepEqual(await declaration.drift(session(pool)), {
    drift: 'fits',
    objects: [],
    leftovers: [],
  });
  assert.deepEqual(
    await rows(
      pool,
      'SELECT kind, name, LEN(checksum) AS checksum FROM app.zukhruf_schema_drift ORDER BY kind, name',
    ),
    [
      { kind: 'function', name: 'app.next_number', checksum: 64 },
      { kind: 'index', name: 'app.runs.runs_by_name', checksum: 64 },
      { kind: 'procedure', name: 'app.forget', checksum: 64 },
      { kind: 'schema', name: 'app', checksum: 64 },
      { kind: 'schema', name: 'App Data', checksum: 64 },
      { kind: 'sequence', name: 'app.numbers', checksum: 64 },
      { kind: 'table', name: 'App Data.Mixed', checksum: 64 },
      { kind: 'table', name: 'app.runs', checksum: 64 },
      { kind: 'view', name: 'app.run_names', checksum: 64 },
    ],
  );
  assert.deepEqual(
    await rows(pool, "SELECT OBJECT_ID(N'dbo.zukhruf_schema_drift') AS ledger"),
    [{ ledger: null }],
  );
});

test('a table that older code made behind a guard has no ledger row, so it is stale, and check throws SchemaDriftError naming each object', async () => {
  await using db = await database();
  const pool = await db.pool();
  await rows(
    pool,
    "IF OBJECT_ID(N'dbo.extraction_coverage', N'U') IS NULL CREATE TABLE dbo.extraction_coverage (stream nvarchar(200) PRIMARY KEY, target_schema nvarchar(200) NOT NULL)",
  );
  const declaration = new SqlServerDeclaration(
    [
      'CREATE TABLE dbo.extraction_coverage (stream nvarchar(200) PRIMARY KEY, target_schema nvarchar(200) NOT NULL)',
      'CREATE INDEX extraction_coverage_target ON dbo.extraction_coverage (target_schema)',
    ],
    { name: 'test' },
  );

  await assert.rejects(declaration.check(session(pool)), (error) => {
    assert.ok(error instanceof SchemaDriftError);
    assert.deepEqual(error.objects, [
      { name: 'dbo.extraction_coverage', kind: 'table', drift: 'stale' },
      {
        name: 'dbo.extraction_coverage.extraction_coverage_target',
        kind: 'index',
        drift: 'missing',
      },
    ]);
    assert.equal(
      error.message,
      [
        'The database does not store the declaration as declared:',
        '  dbo.extraction_coverage (table) is stale.',
        '  dbo.extraction_coverage.extraction_coverage_target (index) is missing.',
        'Apply the declaration.',
      ].join('\n'),
    );
    return true;
  });
});

test('apply with rows keep repairs a warehouse that an older version made: the rows stay, the new column gets its default, and check passes', async () => {
  await using db = await database();
  const pool = await db.pool();
  await rows(pool, 'CREATE SCHEMA _warehouse');
  await rows(
    pool,
    `CREATE TABLE _warehouse.extraction_coverage (stream nvarchar(200) PRIMARY KEY, target_schema nvarchar(200) NOT NULL);
     INSERT INTO _warehouse.extraction_coverage VALUES (N'orders', N'raw'), (N'users', N'raw')`,
  );
  const warehouse = new SqlServerDeclaration(
    [
      'CREATE SCHEMA _warehouse',
      `CREATE TABLE _warehouse.extraction_coverage (
         stream nvarchar(200) PRIMARY KEY,
         target_schema nvarchar(200) NOT NULL,
         reloading bit NOT NULL DEFAULT 0
       )`,
    ],
    { name: 'test', ledgerSchema: '_warehouse' },
  );

  await warehouse.apply(session(pool), { rows: 'keep' });

  await warehouse.check(session(pool));
  assert.deepEqual(
    await rows(
      pool,
      'SELECT * FROM _warehouse.extraction_coverage ORDER BY stream',
    ),
    [
      { stream: 'orders', target_schema: 'raw', reloading: false },
      { stream: 'users', target_schema: 'raw', reloading: false },
    ],
  );
});

test('a changed statement makes its object stale, and the other objects still fit', async () => {
  await using db = await database();
  const pool = await db.pool();
  await new SqlServerDeclaration(
    [
      'CREATE TABLE dbo.runs (id int PRIMARY KEY)',
      'CREATE INDEX runs_id ON dbo.runs (id)',
    ],
    { name: 'test' },
  ).apply(session(pool), { rows: 'replace' });

  const report = await new SqlServerDeclaration(
    [
      'CREATE TABLE dbo.runs (id int PRIMARY KEY, name nvarchar(100))',
      'CREATE INDEX runs_id ON dbo.runs (id)',
    ],
    { name: 'test' },
  ).drift(session(pool));

  assert.deepEqual(report, {
    drift: 'stale',
    objects: [{ name: 'dbo.runs', kind: 'table', drift: 'stale' }],
    leftovers: [],
  });
});

test('an applied object that a person drops by hand is missing, though its ledger row stays', async () => {
  await using db = await database();
  const pool = await db.pool();
  const declaration = new SqlServerDeclaration(
    [
      'CREATE TABLE dbo.runs (id int PRIMARY KEY)',
      'CREATE INDEX runs_id ON dbo.runs (id)',
    ],
    { name: 'test' },
  );
  await declaration.apply(session(pool), { rows: 'replace' });
  await rows(pool, 'DROP INDEX runs_id ON dbo.runs');

  assert.deepEqual(await declaration.drift(session(pool)), {
    drift: 'stale',
    objects: [{ name: 'dbo.runs.runs_id', kind: 'index', drift: 'missing' }],
    leftovers: [],
  });
});

test('a change that a person makes by hand after apply is not seen: the drift stays fits', async () => {
  await using db = await database();
  const pool = await db.pool();
  const declaration = new SqlServerDeclaration(
    ['CREATE TABLE dbo.runs (id int PRIMARY KEY)'],
    { name: 'test' },
  );
  await declaration.apply(session(pool), { rows: 'replace' });
  await rows(pool, 'ALTER TABLE dbo.runs ADD note nvarchar(100)');

  assert.equal((await declaration.drift(session(pool))).drift, 'fits');
});

const notes = [
  'CREATE SCHEMA app',
  `CREATE TABLE app.notes (id int PRIMARY KEY, body nvarchar(100) NOT NULL DEFAULT 'a -- b', title nvarchar(100) DEFAULT N'x', [Label] nvarchar(100), "Tag" int)`,
] as const;

void test.each(
  [
    {
      change: 'a new comment, also a nested one, in a statement',
      table: `CREATE TABLE app.notes ( -- the notes
         id int PRIMARY KEY, /* a /* nested */ comment */ body nvarchar(100) NOT NULL DEFAULT 'a -- b', title nvarchar(100) DEFAULT N'x', [Label] nvarchar(100), "Tag" int)`,
      drift: [],
    },
    {
      change: 'new line wraps, a new indent and a closing semicolon',
      table: `CREATE TABLE app.notes (
          id    int PRIMARY KEY,
          body  nvarchar(100) NOT NULL DEFAULT 'a -- b',
          title nvarchar(100) DEFAULT N'x',
          [Label] nvarchar(100),
          "Tag" int
        );`,
      drift: [],
    },
    {
      change: 'a change in a string after a -- inside it',
      table: `CREATE TABLE app.notes (id int PRIMARY KEY, body nvarchar(100) NOT NULL DEFAULT 'a -- c', title nvarchar(100) DEFAULT N'x', [Label] nvarchar(100), "Tag" int)`,
      drift: [{ name: 'app.notes', kind: 'table', drift: 'stale' }],
    },
    {
      change: "a change in an N'' string",
      table: `CREATE TABLE app.notes (id int PRIMARY KEY, body nvarchar(100) NOT NULL DEFAULT 'a -- b', title nvarchar(100) DEFAULT N'y', [Label] nvarchar(100), "Tag" int)`,
      drift: [{ name: 'app.notes', kind: 'table', drift: 'stale' }],
    },
    {
      change: 'a change of case in a bracketed name',
      table: `CREATE TABLE app.notes (id int PRIMARY KEY, body nvarchar(100) NOT NULL DEFAULT 'a -- b', title nvarchar(100) DEFAULT N'x', [label] nvarchar(100), "Tag" int)`,
      drift: [{ name: 'app.notes', kind: 'table', drift: 'stale' }],
    },
    {
      change: 'a change of case in a quoted name',
      table: `CREATE TABLE app.notes (id int PRIMARY KEY, body nvarchar(100) NOT NULL DEFAULT 'a -- b', title nvarchar(100) DEFAULT N'x', [Label] nvarchar(100), "tag" int)`,
      drift: [{ name: 'app.notes', kind: 'table', drift: 'stale' }],
    },
    {
      change: 'a change of case of a word',
      table: `CREATE TABLE app.notes (id int PRIMARY KEY, body NVARCHAR(100) NOT NULL DEFAULT 'a -- b', title nvarchar(100) DEFAULT N'x', [Label] nvarchar(100), "Tag" int)`,
      drift: [{ name: 'app.notes', kind: 'table', drift: 'stale' }],
    },
  ] as const,
  (row) =>
    test(`the checksum of a statement: ${row.change} is ${row.drift.length === 0 ? 'not drift' : 'drift'}`, async () => {
      await using db = await database();
      const pool = await db.pool();
      await new SqlServerDeclaration(notes, { name: 'test' }).apply(
        session(pool),
        {
          rows: 'replace',
        },
      );

      const report = await new SqlServerDeclaration([notes[0], row.table], {
        name: 'test',
      }).drift(session(pool));

      assert.deepEqual(report, {
        drift: row.drift.length === 0 ? 'fits' : 'stale',
        objects: row.drift,
        leftovers: [],
      });
    }),
);

const UNREADABLE =
  'A statement of a declaration must start with CREATE, a kind (TABLE, INDEX, VIEW, SEQUENCE, FUNCTION, PROCEDURE, TRIGGER, SCHEMA, FULLTEXT CATALOG or FULLTEXT INDEX) and its name: ';

void test.each(
  [
    {
      statement:
        "IF NOT EXISTS (SELECT 1 FROM sys.tables WHERE name = 't') CREATE TABLE app.t (a int)",
      message: 'A declaration does not use IF NOT EXISTS: ',
    },
    {
      statement:
        "IF OBJECT_ID(N'app.t', N'U') IS NULL CREATE TABLE app.t (a int)",
      message: 'A declaration does not use IF NOT EXISTS: ',
    },
    {
      statement: 'CREATE TABLE IF NOT EXISTS app.t (a int)',
      message: 'A declaration does not use IF NOT EXISTS: ',
    },
    {
      statement: 'CREATE TRIGGER t_written ON app.t AFTER INSERT AS SELECT 1',
      message: 'A declared object needs a schema in its name: ',
    },
    {
      statement:
        'CREATE TRIGGER other.t_written ON app.t AFTER INSERT AS SELECT 1',
      message: 'A trigger is in the schema of its table: ',
    },
    {
      statement:
        'CREATE TRIGGER app.t_ddl ON DATABASE AFTER CREATE_TABLE AS SELECT 1',
      message: 'A declared trigger is a DML trigger on a table or a view: ',
    },
    {
      statement:
        'CREATE TRIGGER app.t_logon ON ALL SERVER FOR LOGON AS SELECT 1',
      message: 'A declared trigger is a DML trigger on a table or a view: ',
    },
    {
      statement: 'INSERT INTO app.t VALUES (1)',
      message: UNREADABLE,
    },
    {
      statement: 'CREATE OR ALTER TABLE app.t (a int)',
      message: UNREADABLE,
    },
    {
      statement: 'CREATE UNIQUE TABLE app.t (a int)',
      message: UNREADABLE,
    },
    {
      statement: 'CREATE CLUSTERED COLUMNSTORE INDEX i ON app.t',
      message: UNREADABLE,
    },
    {
      statement: 'CREATE TABLE warehouse.app.t (a int)',
      message: UNREADABLE,
    },
    {
      statement: 'CREATE INDEX app.i ON app.t (a)',
      message: UNREADABLE,
    },
    {
      statement: 'CREATE TABLE t (a int)',
      message: 'A declared object needs a schema in its name: ',
    },
    {
      statement: 'CREATE INDEX i ON t (a)',
      message: 'A declared object needs a schema in its name: ',
    },
    {
      statement: 'CREATE SCHEMA app AUTHORIZATION dbo',
      message: 'A declared schema has only its name: ',
    },
    {
      statement: 'CREATE SCHEMA app CREATE TABLE t (a int)',
      message: 'A declared schema has only its name: ',
    },
    {
      statement: "CREATE TABLE app.t (a nvarchar(10) DEFAULT N'x)",
      message: 'A statement of a declaration must close each string: ',
    },
    {
      statement: 'CREATE TABLE app.[t (a int)',
      message: 'A statement of a declaration must close each quoted name: ',
    },
    {
      statement: 'CREATE TABLE app.a (x int); CREATE TABLE app.b (x int)',
      message: 'An element of a declaration holds one statement: ',
    },
    {
      statement: 'CREATE TABLE app.a (x int)\nGO\nCREATE TABLE app.b (x int)',
      message: 'An element of a declaration holds one statement: ',
    },
    {
      statement:
        'CREATE PROCEDURE app.p AS SELECT 1\n  go 2 -- twice\nCREATE TABLE app.b (x int)',
      message: 'An element of a declaration holds one statement: ',
    },
  ] as const,
  ({ statement, message }) =>
    test(`the constructor refuses ${statement}, and names the element`, () => {
      assert.throws(
        () => new SqlServerDeclaration([statement], { name: 'test' }),
        {
          message: `${message}${statement}`,
        },
      );
    }),
);

test('the constructor refuses two procedures of one qualified name', () => {
  assert.throws(
    () =>
      new SqlServerDeclaration(
        ['CREATE PROCEDURE app.p AS SELECT 1', 'CREATE PROC app.p AS SELECT 2'],
        { name: 'test' },
      ),
    { message: 'A declaration names each object once: procedure app.p' },
  );
});

test('apply with rows replace drops the rows of a stale table and of the declared table that refers to it, and the undeclared views on it read the new table', async () => {
  await using db = await database();
  const pool = await db.pool();
  await new SqlServerDeclaration(
    [
      'CREATE TABLE dbo.runs (id int PRIMARY KEY)',
      'CREATE TABLE dbo.cases (run int NOT NULL REFERENCES dbo.runs (id))',
      'CREATE TABLE dbo.notes (text nvarchar(100))',
    ],
    { name: 'test' },
  ).apply(session(pool), { rows: 'replace' });
  await rows(
    pool,
    `INSERT INTO dbo.runs VALUES (1);
     INSERT INTO dbo.cases VALUES (1);
     INSERT INTO dbo.notes VALUES (N'kept')`,
  );
  await rows(pool, 'CREATE VIEW dbo.run_ids AS SELECT id FROM dbo.runs');
  await rows(
    pool,
    'CREATE VIEW dbo.bound_run_ids WITH SCHEMABINDING AS SELECT id FROM dbo.runs',
  );
  const declaration = new SqlServerDeclaration(
    [
      'CREATE TABLE dbo.runs (id int PRIMARY KEY, name nvarchar(100))',
      'CREATE TABLE dbo.cases (run int NOT NULL REFERENCES dbo.runs (id))',
      'CREATE TABLE dbo.notes (text nvarchar(100))',
    ],
    { name: 'test' },
  );

  await declaration.apply(session(pool), { rows: 'replace' });
  await rows(pool, "INSERT INTO dbo.runs VALUES (7, N'new')");

  assert.equal((await declaration.drift(session(pool))).drift, 'fits');
  assert.deepEqual(
    await rows(
      pool,
      `SELECT (SELECT COUNT(*) FROM dbo.runs) AS runs, (SELECT COUNT(*) FROM dbo.cases) AS cases,
         (SELECT COUNT(*) FROM dbo.notes) AS notes, (SELECT MAX(id) FROM dbo.run_ids) AS run_ids,
         (SELECT MAX(id) FROM dbo.bound_run_ids) AS bound_run_ids`,
    ),
    [{ runs: 1, cases: 0, notes: 1, run_ids: 7, bound_run_ids: 7 }],
  );
});

test('apply with rows keep makes a declared index of a rebuilt table again, so the declaration fits', async () => {
  await using db = await database();
  const pool = await db.pool();
  await new SqlServerDeclaration(
    [
      'CREATE TABLE dbo.runs (id int PRIMARY KEY, name nvarchar(100))',
      'CREATE INDEX runs_by_name ON dbo.runs (name)',
    ],
    { name: 'test' },
  ).apply(session(pool), { rows: 'replace' });
  const declaration = new SqlServerDeclaration(
    [
      'CREATE TABLE dbo.runs (id int PRIMARY KEY, name nvarchar(100), status nvarchar(10))',
      'CREATE INDEX runs_by_name ON dbo.runs (name)',
    ],
    { name: 'test' },
  );

  await declaration.apply(session(pool), { rows: 'keep' });

  assert.deepEqual(await declaration.drift(session(pool)), {
    drift: 'fits',
    objects: [],
    leftovers: [],
  });
});

test('apply with rows keep copies the columns that both tables have: a column that the declaration drops loses its values, and a new one gets its default', async () => {
  await using db = await database();
  const pool = await db.pool();
  await new SqlServerDeclaration(
    [
      'CREATE TABLE dbo.runs (id int PRIMARY KEY, name nvarchar(100) NOT NULL, legacy nvarchar(100))',
    ],
    { name: 'test' },
  ).apply(session(pool), { rows: 'replace' });
  await rows(
    pool,
    "INSERT INTO dbo.runs VALUES (2, N'nightly', N'old'), (1, N'hourly', N'old')",
  );

  await new SqlServerDeclaration(
    [
      "CREATE TABLE dbo.runs (id int PRIMARY KEY, name nvarchar(100) NOT NULL, status nvarchar(20) NOT NULL DEFAULT N'done')",
    ],
    { name: 'test' },
  ).apply(session(pool), { rows: 'keep' });

  assert.deepEqual(await rows(pool, 'SELECT * FROM dbo.runs ORDER BY id'), [
    { id: 1, name: 'hourly', status: 'done' },
    { id: 2, name: 'nightly', status: 'done' },
  ]);
});

test('after apply with rows keep, the constraint names are those of a new database: the declared names, and system names for the rest', async () => {
  await using db = await database();
  const pool = await db.pool();
  const statement =
    "CREATE TABLE dbo.runs (id int IDENTITY CONSTRAINT runs_key PRIMARY KEY, code nvarchar(10) CONSTRAINT runs_code UNIQUE, status nvarchar(10) CONSTRAINT runs_status DEFAULT N'done', size int CHECK (size > 0), parent int CONSTRAINT runs_parent REFERENCES dbo.runs (id))";
  await new SqlServerDeclaration([statement], { name: 'test' }).apply(
    session(pool),
    {
      rows: 'replace',
    },
  );
  await rows(pool, "INSERT INTO dbo.runs (code, size) VALUES (N'a', 1)");

  await new SqlServerDeclaration(
    [`${statement.slice(0, -1)}, name nvarchar(10))`],
    { name: 'test' },
  ).apply(session(pool), { rows: 'keep' });

  assert.deepEqual(
    await rows(
      pool,
      `SELECT CASE WHEN is_system_named = 1 THEN RTRIM(type) COLLATE DATABASE_DEFAULT ELSE name END AS name FROM (
         SELECT name, type, is_system_named FROM sys.key_constraints WHERE parent_object_id = OBJECT_ID(N'dbo.runs')
         UNION ALL SELECT name, type, is_system_named FROM sys.default_constraints WHERE parent_object_id = OBJECT_ID(N'dbo.runs')
         UNION ALL SELECT name, type, is_system_named FROM sys.check_constraints WHERE parent_object_id = OBJECT_ID(N'dbo.runs')
         UNION ALL SELECT name, type, is_system_named FROM sys.foreign_keys WHERE parent_object_id = OBJECT_ID(N'dbo.runs')) AS c
       ORDER BY name`,
    ),
    [
      { name: 'C' },
      { name: 'runs_code' },
      { name: 'runs_key' },
      { name: 'runs_parent' },
      { name: 'runs_status' },
    ],
  );
  assert.deepEqual(
    await rows(
      pool,
      "SELECT name FROM sys.objects WHERE name LIKE N'zukhruf[_]schema[_]drift[_]%'",
    ),
    [],
  );
});

test('apply with rows keep makes again an undeclared view, a schema-bound view and a foreign key of an undeclared table, and not an index or a trigger on the table that the declaration does not name', async () => {
  await using db = await database();
  const pool = await db.pool();
  await new SqlServerDeclaration(
    ['CREATE TABLE dbo.runs (id int PRIMARY KEY, name nvarchar(100) NOT NULL)'],
    { name: 'test' },
  ).apply(session(pool), { rows: 'replace' });
  await rows(
    pool,
    `INSERT INTO dbo.runs VALUES (1, N'nightly');
     CREATE TABLE dbo.cases (run int NOT NULL CONSTRAINT cases_run REFERENCES dbo.runs (id));
     INSERT INTO dbo.cases VALUES (1);
     CREATE INDEX runs_by_name ON dbo.runs (name DESC) INCLUDE (id) WHERE name IS NOT NULL;
     CREATE TABLE dbo.written (name nvarchar(100));`,
  );
  await rows(pool, 'CREATE VIEW dbo.run_names AS SELECT * FROM dbo.runs');
  await rows(
    pool,
    'CREATE VIEW dbo.loud_run_names WITH SCHEMABINDING AS SELECT UPPER(name) AS name FROM dbo.runs',
  );
  await rows(
    pool,
    'CREATE TRIGGER dbo.runs_written ON dbo.runs AFTER INSERT AS INSERT INTO dbo.written SELECT name FROM inserted',
  );

  await new SqlServerDeclaration(
    [
      'CREATE TABLE dbo.runs (id int PRIMARY KEY, name nvarchar(100) NOT NULL, status nvarchar(20))',
    ],
    { name: 'test' },
  ).apply(session(pool), { rows: 'keep' });

  await rows(pool, "INSERT INTO dbo.runs VALUES (2, N'hourly', N'due')");
  assert.deepEqual(
    await rows(pool, 'SELECT name FROM dbo.loud_run_names ORDER BY name'),
    [{ name: 'HOURLY' }, { name: 'NIGHTLY' }],
  );
  assert.deepEqual(
    await rows(pool, 'SELECT id, status FROM dbo.run_names ORDER BY id'),
    [
      { id: 1, status: null },
      { id: 2, status: 'due' },
    ],
  );
  assert.deepEqual(await rows(pool, 'SELECT name FROM dbo.written'), []);
  assert.deepEqual(
    await rows(
      pool,
      `SELECT name FROM sys.indexes WHERE object_id = OBJECT_ID(N'dbo.runs') AND is_primary_key = 0 AND type > 0
       UNION ALL SELECT name FROM sys.triggers WHERE parent_id = OBJECT_ID(N'dbo.runs')`,
    ),
    [],
  );
  await assert.rejects(rows(pool, 'INSERT INTO dbo.cases VALUES (9)'), {
    number: 547,
    message: /cases_run/,
  });
});

test('apply with rows keep makes a disabled foreign key of an undeclared table again disabled', async () => {
  await using db = await database();
  const pool = await db.pool();
  await new SqlServerDeclaration(
    ['CREATE TABLE dbo.runs (id int PRIMARY KEY)'],
    { name: 'test' },
  ).apply(session(pool), { rows: 'replace' });
  await rows(
    pool,
    `CREATE TABLE dbo.cases (run int NOT NULL CONSTRAINT cases_run REFERENCES dbo.runs (id));
     ALTER TABLE dbo.cases NOCHECK CONSTRAINT cases_run;`,
  );

  await new SqlServerDeclaration(
    ['CREATE TABLE dbo.runs (id int PRIMARY KEY, name nvarchar(10))'],
    { name: 'test' },
  ).apply(session(pool), { rows: 'keep' });

  assert.deepEqual(
    await rows(
      pool,
      `SELECT is_disabled AS foreign_key FROM sys.foreign_keys WHERE name = N'cases_run'`,
    ),
    [{ foreign_key: true }],
  );
});

// The indexes and the DML triggers of a table, as the catalog names them.
async function attached(pool: Pool, table: string): Promise<unknown> {
  return {
    indexes: await rows(
      pool,
      `SELECT name FROM sys.indexes WHERE object_id = OBJECT_ID(N'${table}') AND type > 0 ORDER BY name`,
    ),
    triggers: await rows(
      pool,
      `SELECT name FROM sys.triggers WHERE parent_id = OBJECT_ID(N'${table}') ORDER BY name`,
    ),
  };
}

const chats = [
  'CREATE TABLE dbo.chats (id int CONSTRAINT chats_pkey PRIMARY KEY, userId nvarchar(100) NOT NULL)',
  'CREATE INDEX idx_chats_userId ON dbo.chats (userId)',
] as const;

void test.each(['keep', 'replace'] as const, (rowsOption) =>
  test(`apply with rows ${rowsOption} drops an index and a trigger that a person made on a declared table, keeps the declared trigger and the rows, and the drift fits`, async () => {
    await using db = await database();
    const pool = await db.pool();
    const declaration = new SqlServerDeclaration(
      [
        ...chats,
        'CREATE TABLE dbo.written (userId nvarchar(100))',
        'CREATE TRIGGER dbo.chats_written ON dbo.chats AFTER INSERT AS INSERT INTO dbo.written SELECT userId FROM inserted',
      ],
      { name: 'test' },
    );
    await declaration.apply(session(pool), { rows: 'replace' });
    await rows(
      pool,
      `INSERT INTO dbo.chats VALUES (1, N'a'), (2, N'b');
       CREATE INDEX idx_old_chats_userId ON dbo.chats (userId);`,
    );
    await rows(
      pool,
      "CREATE TRIGGER dbo.chats_refused ON dbo.chats AFTER INSERT AS THROW 50000, N'refused', 1",
    );

    await declaration.apply(session(pool), { rows: rowsOption });
    await rows(pool, "INSERT INTO dbo.chats VALUES (3, N'c')");

    assert.deepEqual(await attached(pool, 'dbo.chats'), {
      indexes: [{ name: 'chats_pkey' }, { name: 'idx_chats_userId' }],
      triggers: [{ name: 'chats_written' }],
    });
    assert.deepEqual(
      await rows(pool, 'SELECT id, userId FROM dbo.chats ORDER BY id'),
      [
        { id: 1, userId: 'a' },
        { id: 2, userId: 'b' },
        { id: 3, userId: 'c' },
      ],
    );
    assert.deepEqual(
      await rows(pool, 'SELECT userId FROM dbo.written ORDER BY userId'),
      [{ userId: 'a' }, { userId: 'b' }, { userId: 'c' }],
    );
    assert.equal((await declaration.drift(session(pool))).drift, 'fits');
  }),
);

void test.each(['keep', 'replace'] as const, (rowsOption) =>
  test(`apply with rows ${rowsOption} drops a trigger that a person made on a declared view, and a declared trigger's name on another declared table, which it then makes on its own`, async () => {
    await using db = await database();
    const pool = await db.pool();
    const declaration = new SqlServerDeclaration(
      [
        ...chats,
        'CREATE TABLE dbo.notes (id int PRIMARY KEY)',
        'CREATE VIEW dbo.chat_users AS SELECT DISTINCT id, userId FROM dbo.chats',
        "CREATE TRIGGER dbo.refused ON dbo.notes AFTER INSERT AS IF EXISTS (SELECT 1 FROM inserted WHERE id < 0) THROW 50000, N'refused', 1",
      ],
      { name: 'test' },
    );
    await declaration.apply(session(pool), { rows: 'replace' });
    await rows(
      pool,
      `DROP TRIGGER dbo.refused;
       EXEC (N'CREATE TRIGGER dbo.refused ON dbo.chats AFTER INSERT AS THROW 50000, N''refused'', 1');
       EXEC (N'CREATE TRIGGER dbo.chat_users_insert ON dbo.chat_users INSTEAD OF INSERT AS INSERT INTO dbo.chats SELECT id, userId FROM inserted');`,
    );

    await declaration.apply(session(pool), { rows: rowsOption });

    assert.deepEqual(
      await rows(
        pool,
        `SELECT OBJECT_NAME(parent_id) AS relation, name FROM sys.triggers
         WHERE parent_id IN (OBJECT_ID(N'dbo.chats'), OBJECT_ID(N'dbo.notes'), OBJECT_ID(N'dbo.chat_users')) ORDER BY 1, 2`,
      ),
      [{ relation: 'notes', name: 'refused' }],
    );
    await assert.rejects(
      rows(pool, "INSERT INTO dbo.chat_users VALUES (1, N'a')"),
      { message: /DISTINCT/ },
    );
    assert.equal((await declaration.drift(session(pool))).drift, 'fits');
  }),
);

test('apply keeps an index and a trigger on a table that the declaration does not name, and a view on a declared table', async () => {
  await using db = await database();
  const pool = await db.pool();
  const declaration = new SqlServerDeclaration(chats, { name: 'test' });
  await declaration.apply(session(pool), { rows: 'replace' });
  await rows(
    pool,
    `CREATE TABLE dbo.notes (id int CONSTRAINT notes_pkey PRIMARY KEY, body nvarchar(100));
     CREATE INDEX notes_by_body ON dbo.notes (body);
     CREATE INDEX idx_old_chats_userId ON dbo.chats (userId);`,
  );
  await rows(
    pool,
    "CREATE TRIGGER dbo.notes_refused ON dbo.notes AFTER INSERT AS THROW 50000, N'refused', 1",
  );
  await rows(
    pool,
    'CREATE VIEW dbo.chat_users AS SELECT userId FROM dbo.chats',
  );

  await declaration.apply(session(pool), { rows: 'keep' });

  assert.deepEqual(await attached(pool, 'dbo.notes'), {
    indexes: [{ name: 'notes_by_body' }, { name: 'notes_pkey' }],
    triggers: [{ name: 'notes_refused' }],
  });
  assert.deepEqual(
    await rows(pool, "SELECT name FROM sys.views WHERE name = N'chat_users'"),
    [{ name: 'chat_users' }],
  );
});

test('apply keeps the constraints that the CREATE TABLE of a declared table makes, their indexes, and an index that it names, when it drops an index that a person made', async () => {
  await using db = await database();
  const pool = await db.pool();
  const declaration = new SqlServerDeclaration(
    [
      'CREATE TABLE dbo.users (id int CONSTRAINT users_pkey PRIMARY KEY)',
      'CREATE TABLE dbo.chats (id int CONSTRAINT chats_pkey PRIMARY KEY, userId int NOT NULL CONSTRAINT chats_user REFERENCES dbo.users (id), code nvarchar(20) CONSTRAINT chats_code UNIQUE, CONSTRAINT positive CHECK (id > 0), INDEX chats_by_code_user (code, userId))',
    ],
    { name: 'test' },
  );
  await declaration.apply(session(pool), { rows: 'replace' });
  await rows(pool, 'CREATE INDEX chats_by_user ON dbo.chats (userId)');

  await declaration.apply(session(pool), { rows: 'keep' });

  assert.deepEqual(
    await rows(
      pool,
      "SELECT name, RTRIM(type) AS type FROM sys.objects WHERE parent_object_id = OBJECT_ID(N'dbo.chats') ORDER BY name",
    ),
    [
      { name: 'chats_code', type: 'UQ' },
      { name: 'chats_pkey', type: 'PK' },
      { name: 'chats_user', type: 'F' },
      { name: 'positive', type: 'C' },
    ],
  );
  assert.deepEqual(await attached(pool, 'dbo.chats'), {
    indexes: [
      { name: 'chats_by_code_user' },
      { name: 'chats_code' },
      { name: 'chats_pkey' },
    ],
    triggers: [],
  });
});

test('apply with rows keep keeps the stored identity values, and the next insert gets a larger id', async () => {
  await using db = await database();
  const pool = await db.pool();
  await new SqlServerDeclaration(
    [
      'CREATE TABLE dbo.runs (id int IDENTITY PRIMARY KEY, name nvarchar(10) NOT NULL)',
    ],
    { name: 'test' },
  ).apply(session(pool), { rows: 'replace' });
  await rows(
    pool,
    `INSERT INTO dbo.runs (name) VALUES (N'a'), (N'b'), (N'c');
     DELETE FROM dbo.runs WHERE name = N'a'`,
  );

  await new SqlServerDeclaration(
    [
      'CREATE TABLE dbo.runs (id int IDENTITY PRIMARY KEY, name nvarchar(10) NOT NULL, status nvarchar(10))',
    ],
    { name: 'test' },
  ).apply(session(pool), { rows: 'keep' });
  await rows(pool, "INSERT INTO dbo.runs (name) VALUES (N'd')");

  assert.deepEqual(
    await rows(pool, 'SELECT id, name FROM dbo.runs ORDER BY id'),
    [
      { id: 2, name: 'b' },
      { id: 3, name: 'c' },
      { id: 4, name: 'd' },
    ],
  );
});

void test.each(
  [
    { rows: 'keep', next: '7' },
    { rows: 'replace', next: '1' },
  ] as const,
  (row) =>
    test(`a stale sequence applied with rows ${row.rows} gives ${row.next} next`, async () => {
      await using db = await database();
      const pool = await db.pool();
      await new SqlServerDeclaration(
        ['CREATE SEQUENCE dbo.numbers AS bigint START WITH 1'],
        { name: 'test' },
      ).apply(session(pool), { rows: 'replace' });
      for (let draw = 0; draw < 5; draw += 1)
        await rows(pool, 'SELECT NEXT VALUE FOR dbo.numbers AS value');

      await new SqlServerDeclaration(
        ['CREATE SEQUENCE dbo.numbers AS bigint START WITH 1 INCREMENT BY 2'],
        { name: 'test' },
      ).apply(session(pool), { rows: row.rows });

      assert.deepEqual(
        await rows(
          pool,
          'SELECT CONVERT(nvarchar(20), NEXT VALUE FOR dbo.numbers) AS next',
        ),
        [{ next: row.next }],
      );
    }),
);

test('a stale view, function and procedure are made from their new statements, and a schema-bound view on the view reads the new one', async () => {
  await using db = await database();
  const pool = await db.pool();
  await new SqlServerDeclaration(
    [
      'CREATE VIEW dbo.answer WITH SCHEMABINDING AS SELECT 1 AS value',
      'CREATE FUNCTION dbo.twice(@a int) RETURNS int AS BEGIN RETURN @a * 2; END',
      'CREATE PROCEDURE dbo.say AS SELECT 1 AS said',
    ],
    { name: 'test' },
  ).apply(session(pool), { rows: 'replace' });
  await rows(
    pool,
    'CREATE VIEW dbo.answers WITH SCHEMABINDING AS SELECT value FROM dbo.answer',
  );
  const declaration = new SqlServerDeclaration(
    [
      'CREATE VIEW dbo.answer WITH SCHEMABINDING AS SELECT 42 AS value',
      'CREATE FUNCTION dbo.twice(@a int) RETURNS int AS BEGIN RETURN @a + @a + 1; END',
      'CREATE PROCEDURE dbo.say AS SELECT 2 AS said',
    ],
    { name: 'test' },
  );

  await declaration.apply(session(pool), { rows: 'keep' });

  assert.equal((await declaration.drift(session(pool))).drift, 'fits');
  assert.deepEqual(
    await rows(
      pool,
      'SELECT (SELECT value FROM dbo.answers) AS [view], dbo.twice(2) AS [function]',
    ),
    [{ view: 42, function: 5 }],
  );
  assert.deepEqual(await rows(pool, 'EXEC dbo.say'), [{ said: 2 }]);
});

test('a stored row that does not fit the declared table makes apply fail with the error of the database, and the database stays as it was', async () => {
  await using db = await database();
  const pool = await db.pool();
  await new SqlServerDeclaration(
    ['CREATE TABLE dbo.runs (id int PRIMARY KEY, name nvarchar(10))'],
    { name: 'test' },
  ).apply(session(pool), { rows: 'replace' });
  await rows(pool, 'INSERT INTO dbo.runs VALUES (1, NULL)');
  const declaration = new SqlServerDeclaration(
    [
      'CREATE TABLE dbo.runs (id int PRIMARY KEY, name nvarchar(10) NOT NULL)',
      'CREATE INDEX runs_by_name ON dbo.runs (name)',
    ],
    { name: 'test' },
  );

  await assert.rejects(declaration.apply(session(pool), { rows: 'keep' }), {
    number: 515,
  });

  assert.deepEqual(await declaration.drift(session(pool)), {
    drift: 'stale',
    objects: [
      { name: 'dbo.runs', kind: 'table', drift: 'stale' },
      { name: 'dbo.runs.runs_by_name', kind: 'index', drift: 'missing' },
    ],
    leftovers: [],
  });
  assert.deepEqual(await rows(pool, 'SELECT * FROM dbo.runs'), [
    { id: 1, name: null },
  ]);
});

test('two applies at the same time on a stale database end with one rebuild and the drift fits', async () => {
  await using db = await database();
  const pool = await db.pool();
  await rows(
    pool,
    `CREATE TABLE dbo.runs (id int PRIMARY KEY);
     INSERT INTO dbo.runs SELECT value FROM GENERATE_SERIES(1, 1000);
     CREATE TABLE dbo.made (event nvarchar(100));`,
  );
  await rows(
    pool,
    `CREATE TRIGGER count_made ON DATABASE FOR CREATE_TABLE AS
       INSERT INTO dbo.made VALUES (EVENTDATA().value('(/EVENT_INSTANCE/ObjectName)[1]', 'nvarchar(100)'))`,
  );
  const declaration = new SqlServerDeclaration(
    ['CREATE TABLE dbo.runs (id int PRIMARY KEY, name nvarchar(10))'],
    { name: 'test' },
  );

  await Promise.all([
    declaration.apply(session(pool), { rows: 'keep' }),
    declaration.apply(session(pool), { rows: 'keep' }),
  ]);

  assert.equal((await declaration.drift(session(pool))).drift, 'fits');
  assert.deepEqual(
    await rows(
      pool,
      `SELECT (SELECT COUNT(*) FROM dbo.runs) AS runs,
         (SELECT COUNT(*) FROM dbo.made WHERE event = N'runs') AS rebuilds`,
    ),
    [{ runs: 1000, rebuilds: 1 }],
  );
});

test('apply with no rows throws TypeError and changes nothing', async () => {
  await using db = await database();
  const pool = await db.pool();
  const declaration = new SqlServerDeclaration(
    ['CREATE TABLE dbo.runs (id int PRIMARY KEY)'],
    { name: 'test' },
  );

  await assert.rejects(
    // @ts-expect-error -- a JavaScript caller can leave rows out.
    declaration.apply(session(pool), {}),
    {
      name: 'TypeError',
      message:
        "apply needs rows: 'replace' or 'keep'. It has no default. It got undefined.",
    },
  );
  assert.equal((await declaration.drift(session(pool))).drift, 'missing');
});

// Takes the lock of the package, as ADR 0014 names it, in a transaction of
// another connection.
async function holdTheLock(pool: Pool) {
  const holder = pool.transaction();
  await holder.begin();
  await holder
    .request()
    .query(
      "EXEC sp_getapplock @Resource = N'@zukhruf/schema-drift', @LockMode = 'Exclusive', @LockOwner = 'Transaction'",
    );
  return { [Symbol.asyncDispose]: () => holder.rollback() };
}

test('apply waits while another transaction holds the lock of the package', async (t) => {
  await using db = await database();
  const pool = await db.pool();
  const declaration = new SqlServerDeclaration(
    ['CREATE TABLE dbo.runs (id int PRIMARY KEY)'],
    { name: 'test' },
  );
  let applied: Promise<void>;
  {
    await using _held = await holdTheLock(pool);
    applied = declaration.apply(session(pool), { rows: 'replace' });
    await waitFor(
      async () => {
        assert.deepEqual(
          await rows(
            pool,
            "SELECT COUNT(*) AS waiting FROM sys.dm_tran_locks WHERE resource_type = N'APPLICATION' AND request_status = N'WAIT'",
          ),
          [{ waiting: 1 }],
        );
      },
      { signal: t.signal },
    );
    assert.equal((await declaration.drift(session(pool))).drift, 'missing');
  }
  await applied;

  assert.equal((await declaration.drift(session(pool))).drift, 'fits');
});

test('check does not wait while another transaction holds the lock of the package', async () => {
  await using db = await database();
  const pool = await db.pool();
  await using _held = await holdTheLock(pool);
  const declaration = new SqlServerDeclaration(
    ['CREATE TABLE dbo.runs (id int PRIMARY KEY)'],
    { name: 'test' },
  );
  // A check that waited would fail with the timeout of its request instead
  // of holding the test open.
  const checking = await db.pool({ requestTimeout: 2000 });

  await assert.rejects(declaration.check(session(checking)), SchemaDriftError);
});

// The session a host writes over mssql with a driver that honors the signal
// of each query: an aborted signal stops the query before the pool gets it.
// It keeps the signal of each query and each statement it sent.
const honoring = (pool: Pool, afterSent: (sql: string) => void = () => {}) => {
  const signals: (AbortSignal | undefined)[] = [];
  const sent: string[] = [];
  const send =
    (request: () => ReturnType<Pool['request']>): SqlServerSession['query'] =>
    async (sql, parameters, options) => {
      signals.push(options?.signal);
      options?.signal?.throwIfAborted();
      sent.push(sql);
      const query = request();
      for (const [name, value] of Object.entries(parameters))
        query.input(name, value);
      const { recordset } = await query.query(sql);
      afterSent(sql);
      return recordset ?? [];
    };
  const session: SqlServerSession = {
    query: send(() => pool.request()),
    transaction: async (work) => {
      const transaction = pool.transaction();
      let aborted = false;
      transaction.on('rollback', (byServer: boolean) => {
        aborted = byServer;
      });
      sent.push('BEGIN TRANSACTION');
      await transaction.begin();
      try {
        const inner: SqlServerSession = {
          query: send(() => transaction.request()),
          transaction: async (nested) => nested(inner),
        };
        await work(inner);
        await transaction.commit();
      } catch (error) {
        if (!aborted) await transaction.rollback();
        throw error;
      }
    },
  };
  return { session, signals, sent };
};

const tables = (pool: Pool) =>
  rows(pool, 'SELECT name FROM sys.tables ORDER BY name');

void test.each(
  [
    [
      'drift',
      (
        declaration: SqlServerDeclaration,
        on: SqlServerSession,
        signal: AbortSignal,
      ) => declaration.drift(on, { signal }),
    ],
    [
      'check',
      (
        declaration: SqlServerDeclaration,
        on: SqlServerSession,
        signal: AbortSignal,
      ) => declaration.check(on, { signal }),
    ],
    [
      'apply',
      (
        declaration: SqlServerDeclaration,
        on: SqlServerSession,
        signal: AbortSignal,
      ) => declaration.apply(on, { rows: 'replace', signal }),
    ],
  ] as const,
  ([name, run]) =>
    test(`${name} with an aborted signal rejects with its reason and sends no statement`, async () => {
      await using db = await database();
      const pool = await db.pool();
      const host = honoring(pool);
      const declaration = new SqlServerDeclaration(
        ['CREATE TABLE dbo.runs (id int PRIMARY KEY)'],
        { name: 'test' },
      );
      const reason = new Error('the host stops');

      await assert.rejects(
        run(declaration, host.session, AbortSignal.abort(reason)),
        (error) => error === reason,
      );

      assert.deepEqual(host.sent, []);
      assert.deepEqual(await tables(pool), []);
    }),
);

test('a signal that aborts while apply makes the objects rejects apply with its reason, and the transaction leaves nothing applied', async () => {
  await using db = await database();
  const pool = await db.pool();
  const controller = new AbortController();
  const reason = new Error('the host stops');
  // apply makes each object with sp_executesql: the first one made is runs.
  const host = honoring(pool, (sql) => {
    if (sql.includes('sys.sp_executesql')) controller.abort(reason);
  });
  const declaration = new SqlServerDeclaration(
    [
      'CREATE TABLE dbo.runs (id int PRIMARY KEY)',
      'CREATE TABLE dbo.steps (id int PRIMARY KEY)',
    ],
    { name: 'test' },
  );

  await assert.rejects(
    declaration.apply(host.session, {
      rows: 'replace',
      signal: controller.signal,
    }),
    (error) => error === reason,
  );

  assert.deepEqual(await tables(pool), []);
});

test('drift, check and apply give their signal to each query they send: the apply of a new database, the apply that keeps the rows of a stale table, and the check after it', async () => {
  await using db = await database();
  const pool = await db.pool();
  const host = honoring(pool);
  const { signal } = new AbortController();
  const made = new SqlServerDeclaration(
    [
      'CREATE TABLE dbo.runs (id int PRIMARY KEY)',
      'CREATE INDEX runs_by_id ON dbo.runs (id)',
      'CREATE VIEW dbo.run_ids AS SELECT id FROM dbo.runs',
    ],
    { name: 'test' },
  );
  const changed = new SqlServerDeclaration(
    [
      'CREATE TABLE dbo.runs (id int PRIMARY KEY, name nvarchar(100) NULL)',
      'CREATE INDEX runs_by_id ON dbo.runs (id)',
      'CREATE VIEW dbo.run_ids AS SELECT id FROM dbo.runs',
    ],
    { name: 'test' },
  );

  await made.drift(host.session, { signal });
  await made.apply(host.session, { rows: 'replace', signal });
  await changed.apply(host.session, { rows: 'keep', signal });
  await changed.check(host.session, { signal });

  assert.ok(host.signals.length > 0);
  assert.deepEqual(new Set(host.signals), new Set([signal]));
});

test('statements are the statements the caller gave, in order, in a frozen copy', () => {
  const given = [
    'CREATE SCHEMA app',
    'CREATE TABLE app.runs (id int PRIMARY KEY)',
    'CREATE INDEX runs_by_id ON app.runs (id)',
  ];
  const declaration = new SqlServerDeclaration(given, { name: 'test' });

  given.push('CREATE TABLE app.later (id int)');

  assert.deepEqual(declaration.statements, [
    'CREATE SCHEMA app',
    'CREATE TABLE app.runs (id int PRIMARY KEY)',
    'CREATE INDEX runs_by_id ON app.runs (id)',
  ]);
  assert.throws(
    () =>
      Array.prototype.push.call(declaration.statements, 'CREATE SCHEMA other'),
    TypeError,
  );
});

test('a declaration that composes two declarations of one object is refused by the constructor', () => {
  const store = new SqlServerDeclaration(
    ['CREATE TABLE app.checkpoints (id nvarchar(100) PRIMARY KEY)'],
    { name: 'test' },
  );
  const other = new SqlServerDeclaration(
    ['CREATE TABLE app.checkpoints (id int PRIMARY KEY)'],
    { name: 'test' },
  );

  assert.throws(
    () =>
      new SqlServerDeclaration(
        ['CREATE SCHEMA app', ...store.statements, ...other.statements],
        { name: 'test' },
      ),
    { message: 'A declaration names each object once: table app.checkpoints' },
  );
});

test('a stale function that a schema-bound view calls is replaced, and the views read the new function: an old database with no ledger', async () => {
  await using db = await database();
  const pool = await db.pool();
  await rows(
    pool,
    "CREATE FUNCTION dbo.version() RETURNS nvarchar(10) WITH SCHEMABINDING AS BEGIN RETURN N'old'; END",
  );
  await rows(
    pool,
    'CREATE VIEW dbo.versions WITH SCHEMABINDING AS SELECT dbo.version() AS version',
  );
  await rows(
    pool,
    'CREATE VIEW dbo.loud_versions AS SELECT UPPER(version) AS version FROM dbo.versions',
  );
  const declaration = new SqlServerDeclaration(
    [
      "CREATE FUNCTION dbo.version() RETURNS nvarchar(10) WITH SCHEMABINDING AS BEGIN RETURN N'new'; END",
    ],
    { name: 'test' },
  );

  await declaration.apply(session(pool), { rows: 'keep' });

  assert.equal((await declaration.drift(session(pool))).drift, 'fits');
  assert.deepEqual(
    await rows(
      pool,
      'SELECT (SELECT version FROM dbo.versions) AS versions, (SELECT version FROM dbo.loud_versions) AS loud',
    ),
    [{ versions: 'new', loud: 'NEW' }],
  );
});

test('drift and check need only the query of the session: a session with no transaction checks the tables that apply made', async () => {
  await using db = await database();
  const pool = await db.pool();
  const table = new SqlServerDeclaration(
    ['CREATE TABLE dbo.notes (id int PRIMARY KEY)'],
    { name: 'test' },
  );
  await table.apply(session(pool), { rows: 'keep' });
  const reader: Pick<SqlServerSession, 'query'> = {
    query: session(pool).query,
  };

  await table.check(reader);
  assert.equal((await table.drift(reader)).drift, 'fits');
});

// A table whose triggers write each event into app.audit: one AFTER INSERT
// with a body of several statements, and one AFTER UPDATE.
const audited = [
  'CREATE SCHEMA app',
  'CREATE TABLE app.runs (id int PRIMARY KEY, name nvarchar(100) NOT NULL)',
  'CREATE TABLE app.audit (event nvarchar(200) NOT NULL)',
  `CREATE TRIGGER app.runs_audited ON app.runs AFTER INSERT AS
BEGIN
  SET NOCOUNT ON;
  INSERT INTO app.audit (event) SELECT N'row ' + name FROM inserted;
END;`,
  `CREATE OR ALTER TRIGGER [app].[runs_renamed] ON [app].[runs] AFTER UPDATE AS
BEGIN
  SET NOCOUNT ON;
  INSERT INTO app.audit (event) SELECT N'renamed ' + name FROM inserted;
END`,
] as const;

async function audit(pool: Pool): Promise<unknown[]> {
  return rows(pool, 'SELECT event FROM app.audit ORDER BY event');
}

test('a new database has none of the declared triggers, and apply makes each one with its ledger row, so check passes and each trigger fires', async () => {
  await using db = await database();
  const pool = await db.pool();
  const declaration = new SqlServerDeclaration(audited, {
    name: 'test',
    ledgerSchema: 'app',
  });

  const before = await declaration.drift(session(pool));
  await declaration.apply(session(pool), { rows: 'replace' });
  await declaration.check(session(pool));
  await rows(pool, "INSERT INTO app.runs VALUES (1, N'a'), (2, N'b')");
  await rows(pool, "UPDATE app.runs SET name = N'c' WHERE id = 2");

  assert.deepEqual(before.objects.slice(3), [
    { name: 'app.runs_audited', kind: 'trigger', drift: 'missing' },
    { name: 'app.runs_renamed', kind: 'trigger', drift: 'missing' },
  ]);
  assert.deepEqual(
    await rows(
      pool,
      "SELECT name, LEN(checksum) AS checksum FROM app.zukhruf_schema_drift WHERE kind = N'trigger' ORDER BY name",
    ),
    [
      { name: 'app.runs_audited', checksum: 64 },
      { name: 'app.runs_renamed', checksum: 64 },
    ],
  );
  assert.deepEqual(await audit(pool), [
    { event: 'renamed c' },
    { event: 'row a' },
    { event: 'row b' },
  ]);
});

test('a declared trigger whose name another table holds in its schema is missing', async () => {
  await using db = await database();
  const pool = await db.pool();
  const declaration = new SqlServerDeclaration(audited, { name: 'test' });
  await declaration.apply(session(pool), { rows: 'replace' });
  await rows(
    pool,
    `DROP TRIGGER app.runs_audited;
     CREATE TABLE app.notes (id int);`,
  );
  await rows(
    pool,
    'CREATE TRIGGER app.runs_audited ON app.notes AFTER INSERT AS SELECT 1',
  );

  assert.deepEqual(await declaration.drift(session(pool)), {
    drift: 'stale',
    objects: [{ name: 'app.runs_audited', kind: 'trigger', drift: 'missing' }],
    leftovers: [],
  });
});

void test.each(
  [
    {
      refused: 'a trigger before the table it is on',
      statements: [
        'CREATE TRIGGER app.t ON app.runs AFTER INSERT AS SELECT 1',
        'CREATE TABLE app.runs (id int)',
      ],
    },
    {
      refused: 'a trigger on a table that the declaration does not make',
      statements: ['CREATE TRIGGER app.t ON app.runs AFTER INSERT AS SELECT 1'],
    },
  ] as const,
  ({ refused, statements }) =>
    test(`the constructor refuses ${refused}`, () => {
      assert.throws(
        () => new SqlServerDeclaration(statements, { name: 'test' }),
        {
          message:
            'A trigger of a declaration is on a table or a view that an earlier statement makes: CREATE TRIGGER app.t ON app.runs AFTER INSERT AS SELECT 1',
        },
      );
    }),
);

test('a changed trigger statement makes only the trigger stale, and apply replaces it, so the new trigger fires', async () => {
  await using db = await database();
  const pool = await db.pool();
  await new SqlServerDeclaration(audited, { name: 'test' }).apply(
    session(pool),
    {
      rows: 'replace',
    },
  );
  const changed = new SqlServerDeclaration(
    audited.map((statement) => statement.replace("N'row '", "N'each '")),
    { name: 'test' },
  );

  const report = await changed.drift(session(pool));
  await changed.apply(session(pool), { rows: 'keep' });
  await rows(pool, "INSERT INTO app.runs VALUES (1, N'a')");

  assert.deepEqual(report, {
    drift: 'stale',
    objects: [{ name: 'app.runs_audited', kind: 'trigger', drift: 'stale' }],
    leftovers: [],
  });
  assert.equal((await changed.drift(session(pool))).drift, 'fits');
  assert.deepEqual(await audit(pool), [{ event: 'each a' }]);
});

test('a declared trigger that a person drops by hand is missing, one that a person disables is stale, and apply makes each fire again', async () => {
  await using db = await database();
  const pool = await db.pool();
  const declaration = new SqlServerDeclaration(audited, { name: 'test' });
  await declaration.apply(session(pool), { rows: 'replace' });
  await rows(
    pool,
    `DROP TRIGGER app.runs_renamed;
     DISABLE TRIGGER app.runs_audited ON app.runs;`,
  );

  const report = await declaration.drift(session(pool));
  await declaration.apply(session(pool), { rows: 'keep' });
  await rows(pool, "INSERT INTO app.runs VALUES (1, N'a')");
  await rows(pool, "UPDATE app.runs SET name = N'b'");

  assert.deepEqual(report, {
    drift: 'stale',
    objects: [
      { name: 'app.runs_audited', kind: 'trigger', drift: 'stale' },
      { name: 'app.runs_renamed', kind: 'trigger', drift: 'missing' },
    ],
    leftovers: [],
  });
  assert.equal((await declaration.drift(session(pool))).drift, 'fits');
  assert.deepEqual(await audit(pool), [
    { event: 'renamed b' },
    { event: 'row a' },
  ]);
});

void test.each(['keep', 'replace'] as const, (rowsOption) =>
  test(`a stale table that apply with rows ${rowsOption} makes again gets its declared triggers again, which do not fire for the rows that apply copies`, async () => {
    await using db = await database();
    const pool = await db.pool();
    await new SqlServerDeclaration(audited, { name: 'test' }).apply(
      session(pool),
      {
        rows: 'replace',
      },
    );
    await rows(
      pool,
      "INSERT INTO app.runs VALUES (1, N'a'); DELETE FROM app.audit;",
    );
    const declaration = new SqlServerDeclaration(
      audited.map((statement) =>
        statement.replace(
          'name nvarchar(100) NOT NULL)',
          'name nvarchar(100) NOT NULL, status nvarchar(10))',
        ),
      ),
      { name: 'test' },
    );

    await declaration.apply(session(pool), { rows: rowsOption });
    const copied = await audit(pool);
    await rows(pool, "INSERT INTO app.runs (id, name) VALUES (2, N'b')");

    assert.deepEqual(copied, []);
    assert.deepEqual(await rows(pool, 'SELECT id FROM app.runs ORDER BY id'), [
      ...(rowsOption === 'keep' ? [{ id: 1 }] : []),
      { id: 2 },
    ]);
    assert.equal((await declaration.drift(session(pool))).drift, 'fits');
    assert.deepEqual(await audit(pool), [{ event: 'row b' }]);
  }),
);

test('a declared INSTEAD OF trigger on a stale view is made again after apply replaces the view', async () => {
  await using db = await database();
  const pool = await db.pool();
  const view = (columns: string) => [
    'CREATE SCHEMA app',
    'CREATE TABLE app.runs (id int PRIMARY KEY, name nvarchar(100) NOT NULL)',
    `CREATE VIEW app.run_names AS SELECT DISTINCT ${columns} FROM app.runs`,
    `CREATE TRIGGER app.run_names_insert ON app.run_names INSTEAD OF INSERT AS
BEGIN
  SET NOCOUNT ON;
  INSERT INTO app.runs (id, name) SELECT id, name FROM inserted;
END`,
  ];
  await new SqlServerDeclaration(view('id, name'), { name: 'test' }).apply(
    session(pool),
    {
      rows: 'replace',
    },
  );
  const declaration = new SqlServerDeclaration(
    view('id, name, UPPER(name) AS loud'),
    { name: 'test' },
  );

  await declaration.apply(session(pool), { rows: 'keep' });
  await rows(pool, "INSERT INTO app.run_names (id, name) VALUES (1, N'a')");

  assert.equal((await declaration.drift(session(pool))).drift, 'fits');
  assert.deepEqual(await rows(pool, 'SELECT loud FROM app.run_names'), [
    { loud: 'A' },
  ]);
});

// The ledger of the schema dbo: each row's kind, name and owner.
async function ledger(pool: Pool): Promise<unknown[]> {
  return rows(
    pool,
    'SELECT kind, name, owner FROM dbo.zukhruf_schema_drift ORDER BY kind, name',
  );
}

// The objects of the schema dbo that a statement names, and the indexes of
// its tables, but not the ledger.
async function objects(pool: Pool): Promise<unknown[]> {
  return rows(
    pool,
    `SELECT o.name, RTRIM(o.type) AS type FROM sys.objects AS o
     WHERE o.schema_id = SCHEMA_ID(N'dbo') AND o.is_ms_shipped = 0 AND o.type NOT IN ('PK', 'D', 'UQ', 'C', 'F') AND o.name <> N'zukhruf_schema_drift'
     UNION ALL
     SELECT o.name + N'.' + i.name, N'I' FROM sys.indexes AS i JOIN sys.objects AS o ON o.object_id = i.object_id
     WHERE o.schema_id = SCHEMA_ID(N'dbo') AND o.type = 'U' AND i.type > 0 AND i.is_primary_key = 0 AND o.name <> N'zukhruf_schema_drift'
     ORDER BY 1`,
  );
}

void test.each(
  [
    { given: 'no options', options: undefined },
    { given: 'no name', options: { ledgerSchema: 'dbo' } },
    { given: 'an empty name', options: { name: '' } },
    { given: 'a name of 401 characters', options: { name: 'a'.repeat(401) } },
  ],
  ({ given, options }) =>
    test(`the constructor throws TypeError for a declaration with ${given}`, () => {
      const statements = ['CREATE TABLE dbo.runs (id int PRIMARY KEY)'];

      assert.throws(
        () => {
          // @ts-expect-error -- a JavaScript caller can leave name out.
          return new SqlServerDeclaration(statements, options);
        },
        {
          name: 'TypeError',
          message: `A declaration needs a name of 1 to 400 characters: '<npm package>/<declaration>'. It got ${String(options?.name)}.`,
        },
      );
    }),
);

test('the constructor takes a name of 400 characters', () => {
  const declaration = new SqlServerDeclaration(
    ['CREATE TABLE dbo.runs (id int PRIMARY KEY)'],
    {
      name: 'a'.repeat(400),
    },
  );

  assert.equal(declaration.statements.length, 1);
});

test('an apply adds the owner to a ledger that an older version wrote and claims its rows, though nothing drifted', async () => {
  await using db = await database();
  const pool = await db.pool();
  const declaration = new SqlServerDeclaration(
    [
      'CREATE TABLE dbo.runs (id int PRIMARY KEY)',
      'CREATE INDEX runs_by_id ON dbo.runs (id)',
    ],
    { name: '@zukhruf/runs/sqlserver' },
  );
  await declaration.apply(session(pool), { rows: 'replace' });
  // The ledger as a version before the owner wrote it: no operation of this
  // version makes it.
  await rows(pool, 'ALTER TABLE dbo.zukhruf_schema_drift DROP COLUMN owner');

  await declaration.apply(session(pool), { rows: 'keep' });

  assert.deepEqual(await ledger(pool), [
    {
      kind: 'index',
      name: 'dbo.runs.runs_by_id',
      owner: '@zukhruf/runs/sqlserver',
    },
    { kind: 'table', name: 'dbo.runs', owner: '@zukhruf/runs/sqlserver' },
  ]);
  assert.equal((await declaration.drift(session(pool))).drift, 'fits');
});

test('an apply drops an index that an older version made and its ledger row, which has no owner, when the declaration no longer names it', async () => {
  await using db = await database();
  const pool = await db.pool();
  await new SqlServerDeclaration(
    [
      'CREATE TABLE dbo.runs (id int PRIMARY KEY, name nvarchar(50))',
      'CREATE INDEX runs_by_name ON dbo.runs (name)',
    ],
    { name: 'runs' },
  ).apply(session(pool), { rows: 'replace' });
  // The ledger as a version before the owner wrote it.
  await rows(pool, 'ALTER TABLE dbo.zukhruf_schema_drift DROP COLUMN owner');
  const declaration = new SqlServerDeclaration(
    ['CREATE TABLE dbo.runs (id int PRIMARY KEY, name nvarchar(50))'],
    { name: 'runs' },
  );

  await declaration.apply(session(pool), { rows: 'keep' });

  assert.deepEqual(await objects(pool), [{ name: 'runs', type: 'U' }]);
  assert.deepEqual(await ledger(pool), [
    { kind: 'table', name: 'dbo.runs', owner: 'runs' },
  ]);
});

test('apply refuses a declaration that names an object of another declaration, and changes nothing', async () => {
  await using db = await database();
  const pool = await db.pool();
  await new SqlServerDeclaration(
    ['CREATE TABLE dbo.runs (id int PRIMARY KEY)'],
    { name: '@zukhruf/runs/sqlserver' },
  ).apply(session(pool), { rows: 'replace' });
  const other = new SqlServerDeclaration(
    [
      'CREATE TABLE dbo.notes (id int PRIMARY KEY)',
      'CREATE TABLE dbo.runs (id int PRIMARY KEY)',
    ],
    { name: '@zukhruf/notes/sqlserver' },
  );

  await assert.rejects(other.apply(session(pool), { rows: 'replace' }), {
    name: 'Error',
    message:
      "An object of the declaration belongs to another declaration: dbo.runs (table) belongs to '@zukhruf/runs/sqlserver'.",
  });
  assert.deepEqual(
    await rows(pool, "SELECT OBJECT_ID(N'dbo.notes') AS notes"),
    [{ notes: null }],
  );
  assert.deepEqual(await ledger(pool), [
    { kind: 'table', name: 'dbo.runs', owner: '@zukhruf/runs/sqlserver' },
  ]);
});

test('apply takes a schema that another declaration made, as several Helm releases install into one namespace, and each declaration fits', async () => {
  await using db = await database();
  const pool = await db.pool();
  const runs = new SqlServerDeclaration(
    ['CREATE SCHEMA app', 'CREATE TABLE app.runs (id int PRIMARY KEY)'],
    { name: '@zukhruf/runs/sqlserver' },
  );
  const notes = new SqlServerDeclaration(
    ['CREATE SCHEMA app', 'CREATE TABLE app.notes (id int PRIMARY KEY)'],
    { name: '@zukhruf/notes/sqlserver' },
  );
  await runs.apply(session(pool), { rows: 'replace' });

  await notes.apply(session(pool), { rows: 'replace' });

  await runs.check(session(pool));
  await notes.check(session(pool));
  assert.deepEqual(await ledger(pool), [
    { kind: 'schema', name: 'app', owner: '@zukhruf/runs/sqlserver' },
    { kind: 'table', name: 'app.notes', owner: '@zukhruf/notes/sqlserver' },
    { kind: 'table', name: 'app.runs', owner: '@zukhruf/runs/sqlserver' },
  ]);
});

test('apply with rows keep drops each object that the declaration no longer names: a view, a function, a procedure, a sequence, an index, a trigger and an empty table, and keeps the rows of the tables it names', async () => {
  await using db = await database();
  const pool = await db.pool();
  const runs = 'CREATE TABLE dbo.runs (id int PRIMARY KEY, name nvarchar(50))';
  await new SqlServerDeclaration(
    [
      runs,
      'CREATE INDEX runs_by_name ON dbo.runs (name)',
      'CREATE TABLE dbo.archive (id int PRIMARY KEY)',
      'CREATE VIEW dbo.run_names AS SELECT name FROM dbo.runs',
      'CREATE VIEW dbo.bound_names WITH SCHEMABINDING AS SELECT name FROM dbo.runs',
      'CREATE SEQUENCE dbo.numbers AS bigint START WITH 1',
      'CREATE FUNCTION dbo.twice(@a int) RETURNS int AS BEGIN RETURN @a * 2; END',
      'CREATE PROCEDURE dbo.forget AS BEGIN SET NOCOUNT ON; DELETE FROM dbo.archive; END',
      "CREATE TRIGGER dbo.runs_refused ON dbo.runs AFTER DELETE AS BEGIN THROW 51000, 'refused', 1; END",
    ],
    { name: 'runs' },
  ).apply(session(pool), { rows: 'replace' });
  await rows(pool, "INSERT INTO dbo.runs VALUES (1, N'a')");
  const declaration = new SqlServerDeclaration([runs], { name: 'runs' });

  await declaration.apply(session(pool), { rows: 'keep' });

  assert.deepEqual(await objects(pool), [{ name: 'runs', type: 'U' }]);
  assert.deepEqual(await rows(pool, 'SELECT id, name FROM dbo.runs'), [
    { id: 1, name: 'a' },
  ]);
  assert.deepEqual(await ledger(pool), [
    { kind: 'table', name: 'dbo.runs', owner: 'runs' },
  ]);
  assert.equal((await declaration.drift(session(pool))).drift, 'fits');
});

test('apply with rows keep refuses a removed table that has rows with SchemaDriftError naming the table and its rows, and changes nothing', async () => {
  await using db = await database();
  const pool = await db.pool();
  await new SqlServerDeclaration(
    [
      'CREATE TABLE dbo.runs (id int PRIMARY KEY)',
      'CREATE TABLE dbo.archive (id int PRIMARY KEY)',
      'CREATE VIEW dbo.archived AS SELECT id FROM dbo.archive',
    ],
    { name: 'runs' },
  ).apply(session(pool), { rows: 'replace' });
  await rows(pool, 'INSERT INTO dbo.archive VALUES (1), (2)');
  const declaration = new SqlServerDeclaration(
    ['CREATE TABLE dbo.runs (id int PRIMARY KEY)'],
    { name: 'runs' },
  );
  const before = await ledger(pool);

  const error = await declaration.apply(session(pool), { rows: 'keep' }).then(
    () => undefined,
    (rejected: unknown) => rejected,
  );

  assert.ok(error instanceof SchemaDriftError);
  assert.deepEqual(error.objects, [
    { name: 'dbo.archive', kind: 'table', drift: 'removed', rows: 2 },
  ]);
  assert.equal(
    error.message,
    [
      'The database does not store the declaration as declared:',
      '  dbo.archive (table) is removed and has 2 rows.',
      "Move the rows, or apply with rows: 'replace'.",
    ].join('\n'),
  );
  assert.deepEqual(
    await rows(pool, 'SELECT id FROM dbo.archived ORDER BY id'),
    [{ id: 1 }, { id: 2 }],
  );
  assert.deepEqual(await ledger(pool), before);
});

test('apply with rows replace drops a removed table that has rows, and the removed table that refers to it', async () => {
  await using db = await database();
  const pool = await db.pool();
  await new SqlServerDeclaration(
    [
      'CREATE TABLE dbo.runs (id int PRIMARY KEY)',
      'CREATE TABLE dbo.archive (id int PRIMARY KEY)',
      'CREATE TABLE dbo.archive_notes (id int PRIMARY KEY, archived int REFERENCES dbo.archive (id))',
    ],
    { name: 'runs' },
  ).apply(session(pool), { rows: 'replace' });
  await rows(
    pool,
    'INSERT INTO dbo.runs VALUES (1); INSERT INTO dbo.archive VALUES (1); INSERT INTO dbo.archive_notes VALUES (1, 1)',
  );
  const declaration = new SqlServerDeclaration(
    ['CREATE TABLE dbo.runs (id int PRIMARY KEY)'],
    { name: 'runs' },
  );

  await declaration.apply(session(pool), { rows: 'replace' });

  assert.deepEqual(await objects(pool), [{ name: 'runs', type: 'U' }]);
  assert.deepEqual(await rows(pool, 'SELECT id FROM dbo.runs'), [{ id: 1 }]);
  assert.deepEqual(await ledger(pool), [
    { kind: 'table', name: 'dbo.runs', owner: 'runs' },
  ]);
});

test('apply never drops a schema that the declaration no longer names: it forgets its ledger row', async () => {
  await using db = await database();
  const pool = await db.pool();
  await new SqlServerDeclaration(
    ['CREATE SCHEMA app', 'CREATE TABLE app.runs (id int PRIMARY KEY)'],
    { name: 'runs' },
  ).apply(session(pool), { rows: 'replace' });
  const declaration = new SqlServerDeclaration(
    ['CREATE TABLE dbo.runs (id int PRIMARY KEY)'],
    { name: 'runs' },
  );

  await declaration.apply(session(pool), { rows: 'keep' });

  assert.deepEqual(
    await rows(
      pool,
      "SELECT CASE WHEN SCHEMA_ID(N'app') IS NULL THEN 0 ELSE 1 END AS app, OBJECT_ID(N'app.runs') AS runs",
    ),
    [{ app: 1, runs: null }],
  );
  assert.deepEqual(await ledger(pool), [
    { kind: 'table', name: 'dbo.runs', owner: 'runs' },
  ]);
});

test('apply drops a removed table after the declared schema-bound view that read it, and makes the view from its new statement', async () => {
  await using db = await database();
  const pool = await db.pool();
  await new SqlServerDeclaration(
    [
      'CREATE TABLE dbo.old_runs (id int PRIMARY KEY)',
      'CREATE VIEW dbo.run_ids WITH SCHEMABINDING AS SELECT id FROM dbo.old_runs',
      'CREATE VIEW dbo.all_ids AS SELECT id FROM dbo.old_runs',
    ],
    { name: 'runs' },
  ).apply(session(pool), { rows: 'replace' });
  const declaration = new SqlServerDeclaration(
    [
      'CREATE TABLE dbo.runs (id int PRIMARY KEY)',
      'CREATE VIEW dbo.run_ids WITH SCHEMABINDING AS SELECT id FROM dbo.runs',
      'CREATE VIEW dbo.all_ids AS SELECT id FROM dbo.runs',
    ],
    { name: 'runs' },
  );

  await declaration.apply(session(pool), { rows: 'keep' });
  await rows(pool, 'INSERT INTO dbo.runs VALUES (7)');

  assert.deepEqual(await rows(pool, 'SELECT id FROM dbo.run_ids'), [{ id: 7 }]);
  assert.deepEqual(await rows(pool, 'SELECT id FROM dbo.all_ids'), [{ id: 7 }]);
  assert.deepEqual(
    await rows(pool, "SELECT OBJECT_ID(N'dbo.old_runs') AS old"),
    [{ old: null }],
  );
  assert.equal((await declaration.drift(session(pool))).drift, 'fits');
});

test('a view that no declaration names on a removed table makes apply fail with the error of the database, and the database stays as it was', async () => {
  await using db = await database();
  const pool = await db.pool();
  await new SqlServerDeclaration(
    [
      'CREATE TABLE dbo.runs (id int PRIMARY KEY)',
      'CREATE TABLE dbo.archive (id int PRIMARY KEY)',
    ],
    { name: 'runs' },
  ).apply(session(pool), { rows: 'replace' });
  await rows(pool, 'CREATE VIEW dbo.archived AS SELECT id FROM dbo.archive');
  const declaration = new SqlServerDeclaration(
    ['CREATE TABLE dbo.runs (id int PRIMARY KEY)'],
    { name: 'runs' },
  );
  const before = await ledger(pool);

  await assert.rejects(declaration.apply(session(pool), { rows: 'keep' }), {
    number: 208,
  });
  assert.deepEqual(
    await rows(
      pool,
      "SELECT OBJECT_NAME(OBJECT_ID(N'dbo.archive')) AS archive",
    ),
    [{ archive: 'archive' }],
  );
  assert.deepEqual(await ledger(pool), before);
});

test("a declaration that composes another package's statements owns them under its own name: the other declaration's apply refuses them, and the composite drops them when it stops naming them", async () => {
  await using db = await database();
  const pool = await db.pool();
  const store = new SqlServerDeclaration(
    ['CREATE TABLE dbo.checkpoints (id nvarchar(50) PRIMARY KEY)'],
    { name: '@zukhruf/checkpoint/sqlserver' },
  );
  const warehouse = new SqlServerDeclaration(
    ['CREATE TABLE dbo.runs (id int PRIMARY KEY)', ...store.statements],
    { name: '@elt/warehouse/sqlserver' },
  );

  await warehouse.apply(session(pool), { rows: 'replace' });

  assert.deepEqual(await ledger(pool), [
    {
      kind: 'table',
      name: 'dbo.checkpoints',
      owner: '@elt/warehouse/sqlserver',
    },
    { kind: 'table', name: 'dbo.runs', owner: '@elt/warehouse/sqlserver' },
  ]);
  await store.check(session(pool));
  await assert.rejects(store.apply(session(pool), { rows: 'replace' }), {
    message:
      "An object of the declaration belongs to another declaration: dbo.checkpoints (table) belongs to '@elt/warehouse/sqlserver'.",
  });

  await new SqlServerDeclaration(
    ['CREATE TABLE dbo.runs (id int PRIMARY KEY)'],
    { name: '@elt/warehouse/sqlserver' },
  ).apply(session(pool), { rows: 'keep' });

  assert.deepEqual(
    await rows(pool, "SELECT OBJECT_ID(N'dbo.checkpoints') AS checkpoints"),
    [{ checkpoints: null }],
  );
});

test('apply keeps an index that another declaration owns on a declared table', async () => {
  await using db = await database();
  const pool = await db.pool();
  const chats = new SqlServerDeclaration(
    ['CREATE TABLE dbo.chats (id int PRIMARY KEY, userId nvarchar(50))'],
    { name: 'chats' },
  );
  const search = new SqlServerDeclaration(
    ['CREATE INDEX chats_by_user ON dbo.chats (userId)'],
    { name: 'search' },
  );
  await chats.apply(session(pool), { rows: 'replace' });
  await search.apply(session(pool), { rows: 'replace' });

  await chats.apply(session(pool), { rows: 'keep' });

  await search.check(session(pool));
  assert.deepEqual(await ledger(pool), [
    { kind: 'index', name: 'dbo.chats.chats_by_user', owner: 'search' },
    { kind: 'table', name: 'dbo.chats', owner: 'chats' },
  ]);
});

// The session counts each query that it sends, in the transaction too.
function counting(inner: SqlServerSession): {
  session: SqlServerSession;
  queries: () => number;
} {
  let sent = 0;
  const wrap = (wrapped: SqlServerSession): SqlServerSession => ({
    query: (sql, parameters, options) => {
      sent += 1;
      return wrapped.query(sql, parameters, options);
    },
    transaction: (work) => wrapped.transaction((t) => work(wrap(t))),
  });
  return { session: wrap(inner), queries: () => sent };
}

// A declaration of a schema with its tables, an index on each, a view, a
// function and a trigger; with stale, the first table has a column more.
function sized(schema: string, count: number, stale = false) {
  return new SqlServerDeclaration(
    [
      `CREATE SCHEMA ${schema}`,
      ...Array.from({ length: count }, (_, index) => [
        `CREATE TABLE ${schema}.t${index} (id bigint IDENTITY PRIMARY KEY, name nvarchar(100) NOT NULL${stale && index === 0 ? ', extra int' : ''})`,
        `CREATE INDEX t${index}_name ON ${schema}.t${index} (name)`,
      ]).flat(),
      `CREATE VIEW ${schema}.names AS SELECT name FROM ${schema}.t0`,
      `CREATE FUNCTION ${schema}.one() RETURNS int AS BEGIN RETURN 1; END`,
      `CREATE TRIGGER ${schema}.t0_touch ON ${schema}.t0 AFTER INSERT AS BEGIN SET NOCOUNT ON; END`,
    ],
    { name: `test/${schema}` },
  );
}

// The queries of the call, through the counting session.
async function sent(
  pool: Pool,
  call: (session: SqlServerSession) => Promise<unknown>,
): Promise<number> {
  const { session: wrapped, queries } = counting(session(pool));
  await call(wrapped);
  return queries();
}

// apply sends five queries to a fitting database: the read before its
// transaction, then the four of the transaction. Every declaration pays that
// read, one round trip for each apply, also one that declares no full-text
// statement: a release that removed its full-text index needs it to find the
// leftover and drop it before the transaction (ADR 0019).
test('drift sends two queries to a new database, check and drift one and apply five to a fitting one, for 2 declared tables as for 12', async () => {
  const counts = [];

  for (const [schema, count] of [
    ['few', 2],
    ['many', 12],
  ] as const) {
    await using db = await database();
    const pool = await db.pool();
    const declaration = sized(schema, count);
    const fresh = await sent(pool, (s) => declaration.drift(s));
    await declaration.apply(session(pool), { rows: 'replace' });
    counts.push({
      fresh,
      check: await sent(pool, (s) => declaration.check(s)),
      drift: await sent(pool, (s) => declaration.drift(s)),
      apply: await sent(pool, (s) => declaration.apply(s, { rows: 'keep' })),
    });
  }

  assert.deepEqual(counts, [
    { fresh: 2, check: 1, drift: 1, apply: 5 },
    { fresh: 2, check: 1, drift: 1, apply: 5 },
  ]);
});

test('apply of one stale table sends as many queries for 12 declared tables as for 2', async () => {
  await using db = await database();
  const pool = await db.pool();
  const counts = [];

  for (const [schema, count] of [
    ['few', 2],
    ['many', 12],
  ] as const) {
    await sized(schema, count).apply(session(pool), { rows: 'replace' });
    await rows(pool, `INSERT INTO ${schema}.t0 (name) VALUES (N'kept')`);
    counts.push({
      keep: await sent(pool, (s) =>
        sized(schema, count, true).apply(s, { rows: 'keep' }),
      ),
      replace: await sent(pool, (s) =>
        sized(schema, count).apply(s, { rows: 'replace' }),
      ),
    });
  }

  assert.deepEqual(counts[1], counts[0]);
  assert.deepEqual(await rows(pool, 'SELECT name FROM many.t0'), []);
});

test('apply drops a table that the declaration no longer names after it rebuilds a declared table that referred to it, and the rows of the declared table stay', async () => {
  await using db = await database();
  const pool = await db.pool();
  await new SqlServerDeclaration(
    [
      'CREATE TABLE dbo.kinds (id int PRIMARY KEY)',
      'CREATE TABLE dbo.runs (id int PRIMARY KEY, kind int REFERENCES dbo.kinds (id))',
    ],
    { name: 'runs' },
  ).apply(session(pool), { rows: 'replace' });
  await pool.request().query('INSERT INTO dbo.runs (id) VALUES (1)');
  const declaration = new SqlServerDeclaration(
    ['CREATE TABLE dbo.runs (id int PRIMARY KEY, kind int)'],
    { name: 'runs' },
  );

  await declaration.apply(session(pool), { rows: 'keep' });

  assert.deepEqual(
    await rows(pool, "SELECT OBJECT_ID(N'dbo.kinds') AS kinds"),
    [{ kinds: null }],
  );
  assert.deepEqual(await rows(pool, 'SELECT id FROM dbo.runs'), [{ id: 1 }]);
  assert.equal((await declaration.drift(session(pool))).drift, 'fits');
});

test('drift lists an object that the name owns and no longer names as a leftover, its drift stays fits, and check passes', async () => {
  await using db = await database();
  const pool = await db.pool();
  const runs = 'CREATE TABLE dbo.runs (id int PRIMARY KEY, name nvarchar(100))';
  await new SqlServerDeclaration(
    [
      runs,
      'CREATE INDEX runs_by_name ON dbo.runs (name)',
      'CREATE TABLE dbo.archive (id int PRIMARY KEY)',
    ],
    { name: 'runs' },
  ).apply(session(pool), { rows: 'replace' });
  const declaration = new SqlServerDeclaration([runs], { name: 'runs' });

  assert.deepEqual(await declaration.drift(session(pool)), {
    drift: 'fits',
    objects: [],
    leftovers: [
      { name: 'dbo.runs.runs_by_name', kind: 'index' },
      { name: 'dbo.archive', kind: 'table' },
    ],
  });
  await declaration.check(session(pool));
});

test('drift of a ledger that a version before the owner wrote lists no leftover', async () => {
  await using db = await database();
  const pool = await db.pool();
  const runs = 'CREATE TABLE dbo.runs (id int PRIMARY KEY)';
  await new SqlServerDeclaration(
    [runs, 'CREATE TABLE dbo.archive (id int PRIMARY KEY)'],
    { name: 'runs' },
  ).apply(session(pool), { rows: 'replace' });
  await pool
    .request()
    .query('ALTER TABLE dbo.zukhruf_schema_drift DROP COLUMN owner');

  assert.deepEqual(
    await new SqlServerDeclaration([runs], { name: 'runs' }).drift(
      session(pool),
    ),
    { drift: 'fits', objects: [], leftovers: [] },
  );
});

// SQL Server 2025 crashes at start about once in 41 starts when an arm64
// engine emulates amd64 (#5469), so a test of a 2025 server runs only where
// the engine runs amd64 natively, as on CI.
const emulation = await SqlServer.emulation({ environment: process.env });

const fullTextSearch = () =>
  new SqlServer({
    environment: process.env,
    image: 'mcr.microsoft.com/mssql/server:2025-latest',
    fullTextSearch: true,
  }).database();

const DOCS =
  'CREATE TABLE app.docs (id int NOT NULL CONSTRAINT pk_docs PRIMARY KEY, body nvarchar(max) NOT NULL)';
const CATALOG = 'CREATE FULLTEXT CATALOG docs_catalog';
const FULL_TEXT_INDEX =
  'CREATE FULLTEXT INDEX ON app.docs (body LANGUAGE 1033) KEY INDEX pk_docs ON docs_catalog WITH STOPLIST = SYSTEM, CHANGE_TRACKING AUTO';

// The full-text index of each table, with its key index and its catalog.
const FULL_TEXT_INDEXES = `SELECT s.name + N'.' + o.name AS [table], i.name AS key_index, c.name AS catalog, f.change_tracking_state_desc AS tracking
FROM sys.fulltext_indexes AS f
JOIN sys.objects AS o ON o.object_id = f.object_id
JOIN sys.schemas AS s ON s.schema_id = o.schema_id
JOIN sys.indexes AS i ON i.object_id = f.object_id AND i.index_id = f.unique_index_id
JOIN sys.fulltext_catalogs AS c ON c.fulltext_catalog_id = f.fulltext_catalog_id
ORDER BY 1`;

test(
  'on a server without Full-Text Search, apply rejects with the error of the database, 7609',
  { skip: emulation },
  async () => {
    await using db = await new SqlServer({
      environment: process.env,
      image: 'mcr.microsoft.com/mssql/server:2025-latest',
    }).database();
    const pool = await db.pool();
    const declaration = new SqlServerDeclaration(
      ['CREATE SCHEMA app', DOCS, CATALOG, FULL_TEXT_INDEX],
      { name: 'test' },
    );

    await assert.rejects(
      declaration.apply(session(pool), { rows: 'replace' }),
      { number: 7609 },
    );
  },
);

test(
  'a full-text statement that fails leaves no lock of the package on the session',
  { skip: emulation },
  async () => {
    await using db = await fullTextSearch();
    const pool = await db.pool();
    // A key index must be unique (error 7653).
    const declaration = new SqlServerDeclaration(
      [
        'CREATE SCHEMA app',
        DOCS,
        'CREATE INDEX docs_by_id ON app.docs (id)',
        CATALOG,
        'CREATE FULLTEXT INDEX ON app.docs (body) KEY INDEX docs_by_id ON docs_catalog',
      ],
      { name: 'test' },
    );

    await assert.rejects(
      declaration.apply(session(pool), { rows: 'replace' }),
      { number: 7653 },
    );
    assert.deepEqual(
      await rows(
        pool,
        "SELECT request_session_id FROM sys.dm_tran_locks WHERE resource_type = N'APPLICATION' AND resource_database_id = DB_ID()",
      ),
      [],
    );
  },
);

test(
  'apply makes a declared full-text catalog and full-text index with their ledger rows, and check then passes',
  { skip: emulation },
  async () => {
    await using db = await fullTextSearch();
    const pool = await db.pool();
    const declaration = new SqlServerDeclaration(
      ['CREATE SCHEMA app', DOCS, CATALOG, FULL_TEXT_INDEX],
      { name: 'test' },
    );

    const before = await declaration.drift(session(pool));
    await declaration.apply(session(pool), { rows: 'replace' });

    assert.deepEqual(before, {
      drift: 'missing',
      objects: [
        { name: 'app', kind: 'schema', drift: 'missing' },
        { name: 'app.docs', kind: 'table', drift: 'missing' },
        { name: 'docs_catalog', kind: 'fulltext catalog', drift: 'missing' },
        { name: 'app.docs', kind: 'fulltext index', drift: 'missing' },
      ],
      leftovers: [],
    });
    await declaration.check(session(pool));
    assert.deepEqual(await rows(pool, FULL_TEXT_INDEXES), [
      {
        table: 'app.docs',
        key_index: 'pk_docs',
        catalog: 'docs_catalog',
        tracking: 'AUTO',
      },
    ]);
    assert.deepEqual(
      await rows(
        pool,
        "SELECT kind, name, owner FROM dbo.zukhruf_schema_drift WHERE kind LIKE N'fulltext %' ORDER BY kind",
      ),
      [
        { kind: 'fulltext catalog', name: 'docs_catalog', owner: 'test' },
        { kind: 'fulltext index', name: 'app.docs', owner: 'test' },
      ],
    );
  },
);

void test.each(
  [
    {
      change: 'a person drops the full-text index by hand',
      by: 'DROP FULLTEXT INDEX ON app.docs',
      declared: FULL_TEXT_INDEX,
      drift: 'missing',
    },
    {
      change: 'the statement of the full-text index changes',
      by: 'SELECT 1',
      declared: FULL_TEXT_INDEX.replace(
        'CHANGE_TRACKING AUTO',
        'CHANGE_TRACKING MANUAL',
      ),
      drift: 'stale',
    },
  ] as const,
  ({ change, by, declared, drift }) =>
    test(
      `drift reports the full-text index ${drift} when ${change}`,
      { skip: emulation },
      async () => {
        await using db = await fullTextSearch();
        const pool = await db.pool();
        await new SqlServerDeclaration(
          ['CREATE SCHEMA app', DOCS, CATALOG, FULL_TEXT_INDEX],
          { name: 'test' },
        ).apply(session(pool), { rows: 'replace' });
        await rows(pool, by);

        const report = await new SqlServerDeclaration(
          ['CREATE SCHEMA app', DOCS, CATALOG, declared],
          { name: 'test' },
        ).drift(session(pool));

        assert.deepEqual(report, {
          drift: 'stale',
          objects: [{ name: 'app.docs', kind: 'fulltext index', drift }],
          leftovers: [],
        });
      },
    ),
);

void test.each(
  [
    {
      change: 'the full-text index and its key index',
      tracking: 'MANUAL',
    },
    { change: 'only its key index', tracking: 'AUTO' },
  ] as const,
  ({ change, tracking }) =>
    test(
      `apply replaces a stale key index of a full-text index, which cannot drop while the full-text index uses it, when ${change} change, and the declaration fits`,
      { skip: emulation },
      async () => {
        await using db = await fullTextSearch();
        const pool = await db.pool();
        const fullTextIndex = (changeTracking: string) =>
          `CREATE FULLTEXT INDEX ON app.docs (body) KEY INDEX docs_key ON docs_catalog WITH CHANGE_TRACKING ${changeTracking}`;
        await new SqlServerDeclaration(
          [
            'CREATE SCHEMA app',
            DOCS,
            'CREATE UNIQUE INDEX docs_key ON app.docs (id)',
            CATALOG,
            fullTextIndex('AUTO'),
          ],
          { name: 'test' },
        ).apply(session(pool), { rows: 'keep' });
        const declaration = new SqlServerDeclaration(
          [
            'CREATE SCHEMA app',
            DOCS,
            'CREATE UNIQUE INDEX docs_key ON app.docs (id) WITH (FILLFACTOR = 90)',
            CATALOG,
            fullTextIndex(tracking),
          ],
          { name: 'test' },
        );

        await declaration.apply(session(pool), { rows: 'keep' });

        await declaration.check(session(pool));
        assert.deepEqual(await rows(pool, FULL_TEXT_INDEXES), [
          {
            table: 'app.docs',
            key_index: 'docs_key',
            catalog: 'docs_catalog',
            tracking,
          },
        ]);
      },
    ),
);

void test.each(['keep', 'replace'] as const, (rowsOption) =>
  test(
    `a table that apply with rows ${rowsOption} makes again gets its full-text index back, and the declaration fits`,
    { skip: emulation },
    async () => {
      await using db = await fullTextSearch();
      const pool = await db.pool();
      await new SqlServerDeclaration(
        ['CREATE SCHEMA app', DOCS, CATALOG, FULL_TEXT_INDEX],
        { name: 'test' },
      ).apply(session(pool), { rows: rowsOption });
      await rows(pool, "INSERT INTO app.docs (id, body) VALUES (1, N'one')");
      const declaration = new SqlServerDeclaration(
        [
          'CREATE SCHEMA app',
          'CREATE TABLE app.docs (id int NOT NULL CONSTRAINT pk_docs PRIMARY KEY, body nvarchar(max) NOT NULL, title nvarchar(100) NULL)',
          CATALOG,
          FULL_TEXT_INDEX,
        ],
        { name: 'test' },
      );

      await declaration.apply(session(pool), { rows: rowsOption });

      await declaration.check(session(pool));
      assert.deepEqual(await rows(pool, FULL_TEXT_INDEXES), [
        {
          table: 'app.docs',
          key_index: 'pk_docs',
          catalog: 'docs_catalog',
          tracking: 'AUTO',
        },
      ]);
      assert.deepEqual(
        await rows(pool, 'SELECT id FROM app.docs'),
        rowsOption === 'keep' ? [{ id: 1 }] : [],
      );
    },
  ),
);

test(
  'apply drops the full-text index and the catalog that the declaration no longer names, with their ledger rows',
  { skip: emulation },
  async () => {
    await using db = await fullTextSearch();
    const pool = await db.pool();
    await new SqlServerDeclaration(
      ['CREATE SCHEMA app', DOCS, CATALOG, FULL_TEXT_INDEX],
      { name: 'test' },
    ).apply(session(pool), { rows: 'keep' });
    const declaration = new SqlServerDeclaration(['CREATE SCHEMA app', DOCS], {
      name: 'test',
    });
    const before = await declaration.drift(session(pool));

    await declaration.apply(session(pool), { rows: 'keep' });

    assert.deepEqual(before.leftovers, [
      { name: 'docs_catalog', kind: 'fulltext catalog' },
      { name: 'app.docs', kind: 'fulltext index' },
    ]);
    assert.deepEqual(await declaration.drift(session(pool)), {
      drift: 'fits',
      objects: [],
      leftovers: [],
    });
    assert.deepEqual(
      await rows(
        pool,
        "SELECT (SELECT COUNT(*) FROM sys.fulltext_indexes) AS indexes, (SELECT COUNT(*) FROM sys.fulltext_catalogs) AS catalogs, (SELECT COUNT(*) FROM dbo.zukhruf_schema_drift WHERE kind LIKE N'fulltext %') AS ledger",
      ),
      [{ indexes: 0, catalogs: 0, ledger: 0 }],
    );
  },
);

test('the constructor refuses a full-text catalog with a schema in its name, which SQL Server refuses too', () => {
  const statement = 'CREATE FULLTEXT CATALOG app.docs_catalog';

  assert.throws(() => new SqlServerDeclaration([statement], { name: 'test' }), {
    message: `A full-text catalog has no schema in its name: ${statement}`,
  });
});
