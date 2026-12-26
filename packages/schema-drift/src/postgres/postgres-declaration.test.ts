import assert from 'node:assert/strict';
import { hash } from 'node:crypto';

import { test } from '@zukhruf/parameterized-test';
import { NodePostgresQueryable } from '@zukhruf/sql/pg';
import type { PostgresQueryable } from '@zukhruf/sql/postgres';
import { waitFor } from '@zukhruf/testing/async';
import { Postgres, type PostgresDatabase } from '@zukhruf/testing/postgres';

import { SchemaDriftError } from '../index.ts';
import { PostgresDeclaration } from '../postgres.ts';

type Pool = ReturnType<PostgresDatabase['pool']>;

const database = () => new Postgres({ environment: process.env }).database();

async function rows(pool: Pool, sql: string): Promise<unknown[]> {
  return (await pool.query<Record<string, unknown>>(sql)).rows;
}

// The relations of a schema, as the catalog names them.
async function relations(pool: Pool, schema: string): Promise<unknown[]> {
  return (
    await pool.query<Record<string, unknown>>(
      `SELECT c.relname AS name, c.relkind AS kind FROM pg_class AS c JOIN pg_namespace AS n ON n.oid = c.relnamespace
       WHERE n.nspname = $1 ORDER BY c.relname`,
      [schema],
    )
  ).rows;
}

test('a new database stores none of a declaration, and apply makes each object and its ledger row in the ledger schema', async () => {
  await using db = await database();
  const pool = db.pool();
  const declaration = new PostgresDeclaration(
    [
      'CREATE SCHEMA app',
      'CREATE TABLE app.runs (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, name text NOT NULL)',
      'CREATE UNIQUE INDEX runs_by_name ON app.runs (name)',
      'CREATE OR REPLACE VIEW app.run_names AS SELECT name FROM app.runs',
      'CREATE SEQUENCE app.numbers',
      "CREATE FUNCTION app.next_number() RETURNS bigint LANGUAGE sql AS $$ SELECT nextval('app.numbers') $$",
      'CREATE PROCEDURE app.forget() LANGUAGE sql AS $$ DELETE FROM app.runs $$',
      'CREATE SCHEMA "App Data"',
      'CREATE TABLE "App Data"."Mixed" (a int)',
      'CREATE TABLE App.Folded (a int)',
    ],
    { name: 'test', ledgerSchema: 'app' },
  );

  const before = await declaration.drift(
    new NodePostgresQueryable(pool, globalThis),
  );
  await declaration.apply(new NodePostgresQueryable(pool, globalThis), {
    rows: 'replace',
  });

  assert.deepEqual(before, {
    drift: 'missing',
    objects: [
      { name: 'app', kind: 'schema', drift: 'missing' },
      { name: 'app.runs', kind: 'table', drift: 'missing' },
      { name: 'app.runs_by_name', kind: 'index', drift: 'missing' },
      { name: 'app.run_names', kind: 'view', drift: 'missing' },
      { name: 'app.numbers', kind: 'sequence', drift: 'missing' },
      { name: 'app.next_number', kind: 'function', drift: 'missing' },
      { name: 'app.forget', kind: 'procedure', drift: 'missing' },
      { name: 'App Data', kind: 'schema', drift: 'missing' },
      { name: 'App Data.Mixed', kind: 'table', drift: 'missing' },
      { name: 'app.folded', kind: 'table', drift: 'missing' },
    ],
    leftovers: [],
  });
  assert.deepEqual(
    await declaration.drift(new NodePostgresQueryable(pool, globalThis)),
    {
      drift: 'fits',
      objects: [],
      leftovers: [],
    },
  );
  assert.deepEqual(
    await rows(
      pool,
      'SELECT kind, name, length(checksum) AS checksum FROM app.zukhruf_schema_drift ORDER BY kind, name',
    ),
    [
      { kind: 'function', name: 'app.next_number', checksum: 64 },
      { kind: 'index', name: 'app.runs_by_name', checksum: 64 },
      { kind: 'procedure', name: 'app.forget', checksum: 64 },
      { kind: 'schema', name: 'App Data', checksum: 64 },
      { kind: 'schema', name: 'app', checksum: 64 },
      { kind: 'sequence', name: 'app.numbers', checksum: 64 },
      { kind: 'table', name: 'App Data.Mixed', checksum: 64 },
      { kind: 'table', name: 'app.folded', checksum: 64 },
      { kind: 'table', name: 'app.runs', checksum: 64 },
      { kind: 'view', name: 'app.run_names', checksum: 64 },
    ],
  );
  assert.deepEqual(
    await rows(
      pool,
      "SELECT to_regclass('public.zukhruf_schema_drift') AS ledger",
    ),
    [{ ledger: null }],
  );
});

test('apply on a database with no ledger succeeds through a session whose transaction ends on any failed query, as those of pg-boss and postgres.js do', async () => {
  await using db = await database();
  const pool = db.pool();
  // The fromPglite adapter of pg-boss rolls the transaction back before it
  // rethrows a failed query, and sql.begin of postgres.js rethrows a failed
  // query at the end of the transaction, even one the work caught (#7010).
  const ending: PostgresQueryable = {
    query: async (sql, parameters) =>
      (await pool.query<Record<string, unknown>>(sql, [...parameters])).rows,
    transaction: async (work) => {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const inner: PostgresQueryable = {
          query: async (sql, parameters) => {
            try {
              const result = await client.query<Record<string, unknown>>(sql, [
                ...parameters,
              ]);
              return result.rows;
            } catch (error) {
              await client.query('ROLLBACK');
              throw error;
            }
          },
          transaction: async (nested) => nested(inner),
        };
        const result = await work(inner);
        await client.query('COMMIT');
        return result;
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
    },
  };
  const declaration = new PostgresDeclaration(
    [
      'CREATE TABLE public.jobs (id bigint PRIMARY KEY, name text NOT NULL)',
      'CREATE INDEX jobs_by_name ON public.jobs (name)',
    ],
    { name: 'test' },
  );

  await declaration.apply(ending, { rows: 'replace' });

  assert.deepEqual(
    await rows(
      pool,
      'SELECT kind, name FROM public.zukhruf_schema_drift ORDER BY kind, name',
    ),
    [
      { kind: 'index', name: 'public.jobs_by_name' },
      { kind: 'table', name: 'public.jobs' },
    ],
  );
  assert.deepEqual(await declaration.drift(ending), {
    drift: 'fits',
    objects: [],
    leftovers: [],
  });
});

test('a table that older code made with IF NOT EXISTS has no ledger row, so it is stale, and check throws SchemaDriftError naming each object', async () => {
  await using db = await database();
  const pool = db.pool();
  await pool.query(
    'CREATE TABLE IF NOT EXISTS public.extraction_coverage (stream text PRIMARY KEY, target_schema text NOT NULL)',
  );
  const declaration = new PostgresDeclaration(
    [
      'CREATE TABLE public.extraction_coverage (stream text PRIMARY KEY, target_schema text NOT NULL)',
      'CREATE INDEX extraction_coverage_target ON public.extraction_coverage (target_schema)',
    ],
    { name: 'test' },
  );

  await assert.rejects(
    declaration.check(new NodePostgresQueryable(pool, globalThis)),
    (error) => {
      assert.ok(error instanceof SchemaDriftError);
      assert.deepEqual(error.objects, [
        { name: 'public.extraction_coverage', kind: 'table', drift: 'stale' },
        {
          name: 'public.extraction_coverage_target',
          kind: 'index',
          drift: 'missing',
        },
      ]);
      assert.equal(
        error.message,
        [
          'The database does not store the declaration as declared:',
          '  public.extraction_coverage (table) is stale.',
          '  public.extraction_coverage_target (index) is missing.',
          'Apply the declaration.',
        ].join('\n'),
      );
      return true;
    },
  );
});

test('apply with rows keep repairs a warehouse that an older version made: the rows stay, the new column gets its default, and check passes', async () => {
  await using db = await database();
  const pool = db.pool();
  await pool.query(`CREATE SCHEMA _warehouse;
    CREATE TABLE IF NOT EXISTS _warehouse.extraction_coverage (stream text PRIMARY KEY, target_schema text NOT NULL);
    INSERT INTO _warehouse.extraction_coverage VALUES ('orders', 'raw'), ('users', 'raw')`);
  const warehouse = new PostgresDeclaration(
    [
      'CREATE SCHEMA _warehouse',
      `CREATE TABLE _warehouse.extraction_coverage (
         stream text PRIMARY KEY,
         target_schema text NOT NULL,
         reloading boolean NOT NULL DEFAULT false
       )`,
    ],
    { name: 'test', ledgerSchema: '_warehouse' },
  );

  await warehouse.apply(new NodePostgresQueryable(pool, globalThis), {
    rows: 'keep',
  });

  await warehouse.check(new NodePostgresQueryable(pool, globalThis));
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
  const pool = db.pool();
  await new PostgresDeclaration(
    [
      'CREATE TABLE public.runs (id int PRIMARY KEY)',
      'CREATE INDEX runs_id ON public.runs (id)',
    ],
    { name: 'test' },
  ).apply(new NodePostgresQueryable(pool, globalThis), { rows: 'replace' });

  const report = await new PostgresDeclaration(
    [
      'CREATE TABLE public.runs (id int PRIMARY KEY, name text)',
      'CREATE INDEX runs_id ON public.runs (id)',
    ],
    { name: 'test' },
  ).drift(new NodePostgresQueryable(pool, globalThis));

  assert.deepEqual(report, {
    drift: 'stale',
    objects: [{ name: 'public.runs', kind: 'table', drift: 'stale' }],
    leftovers: [],
  });
});

test('an applied object that a person drops by hand is missing, though its ledger row stays', async () => {
  await using db = await database();
  const pool = db.pool();
  const declaration = new PostgresDeclaration(
    [
      'CREATE TABLE public.runs (id int PRIMARY KEY)',
      'CREATE INDEX runs_id ON public.runs (id)',
    ],
    { name: 'test' },
  );
  await declaration.apply(new NodePostgresQueryable(pool, globalThis), {
    rows: 'replace',
  });
  await pool.query('DROP INDEX public.runs_id');

  assert.deepEqual(
    await declaration.drift(new NodePostgresQueryable(pool, globalThis)),
    {
      drift: 'stale',
      objects: [{ name: 'public.runs_id', kind: 'index', drift: 'missing' }],
      leftovers: [],
    },
  );
});

test('a change that a person makes by hand after apply is not seen: the drift stays fits', async () => {
  await using db = await database();
  const pool = db.pool();
  const declaration = new PostgresDeclaration(
    ['CREATE TABLE public.runs (id int PRIMARY KEY)'],
    { name: 'test' },
  );
  await declaration.apply(new NodePostgresQueryable(pool, globalThis), {
    rows: 'replace',
  });
  await pool.query('ALTER TABLE public.runs ADD COLUMN note text');

  assert.equal(
    (await declaration.drift(new NodePostgresQueryable(pool, globalThis)))
      .drift,
    'fits',
  );
});

test('the checksum of a statement: a space inside a number is drift, since a number is one token', async () => {
  await using db = await database();
  const pool = db.pool();
  await new PostgresDeclaration(
    [
      'CREATE TABLE public.limits (id int PRIMARY KEY, size int NOT NULL DEFAULT 100)',
    ],
    { name: 'test' },
  ).apply(new NodePostgresQueryable(pool, globalThis), { rows: 'replace' });

  const spaced = new PostgresDeclaration(
    [
      'CREATE TABLE public.limits (id int PRIMARY KEY, size int NOT NULL DEFAULT 1 00)',
    ],
    { name: 'test' },
  );

  assert.deepEqual(
    await spaced.drift(new NodePostgresQueryable(pool, globalThis)),
    {
      drift: 'stale',
      objects: [{ name: 'public.limits', kind: 'table', drift: 'stale' }],
      leftovers: [],
    },
  );
});

const UNREADABLE =
  'A statement of a declaration must start with CREATE, a kind (TABLE, INDEX, VIEW, SEQUENCE, FUNCTION, PROCEDURE, TRIGGER or SCHEMA) and its name, or with COMMENT ON: ';

const UNREADABLE_COMMENT =
  'A comment of a declaration must be COMMENT ON, a kind (TABLE, VIEW, COLUMN, INDEX, SEQUENCE, FUNCTION, PROCEDURE or SCHEMA), its name with its schema, IS and a text: ';

const notes = [
  'CREATE SCHEMA app',
  `CREATE TABLE app.notes (id int PRIMARY KEY, body text NOT NULL DEFAULT 'a -- b', "Label" text)`,
  'CREATE FUNCTION app.shout(t text) RETURNS text LANGUAGE sql AS $body$ SELECT upper(t) $body$',
] as const;

void test.each(
  [
    {
      change: 'a new comment, also a nested one, in a statement',
      table: `CREATE TABLE app.notes ( -- the notes
         id int PRIMARY KEY, /* a /* nested */ comment */ body text NOT NULL DEFAULT 'a -- b', "Label" text)`,
      drift: [],
    },
    {
      change: 'new line wraps, a new indent and a closing semicolon',
      table: `CREATE TABLE app.notes (
          id   int PRIMARY KEY,
          body text NOT NULL DEFAULT 'a -- b',
          "Label" text
        );`,
      drift: [],
    },
    {
      change: 'a change in a string after a -- inside it',
      table: `CREATE TABLE app.notes (id int PRIMARY KEY, body text NOT NULL DEFAULT 'a -- c', "Label" text)`,
      drift: [{ name: 'app.notes', kind: 'table', drift: 'stale' }],
    },
    {
      change: 'a change of case in a quoted name',
      table: `CREATE TABLE app.notes (id int PRIMARY KEY, body text NOT NULL DEFAULT 'a -- b', "label" text)`,
      drift: [{ name: 'app.notes', kind: 'table', drift: 'stale' }],
    },
    {
      change: 'a change of case of a word',
      table: `CREATE TABLE app.notes (id int PRIMARY KEY, body TEXT NOT NULL DEFAULT 'a -- b', "Label" text)`,
      drift: [{ name: 'app.notes', kind: 'table', drift: 'stale' }],
    },
    {
      change: 'a change in a dollar-quoted body',
      shout:
        'CREATE FUNCTION app.shout(t text) RETURNS text LANGUAGE sql AS $body$ SELECT lower(t) $body$',
      drift: [{ name: 'app.shout', kind: 'function', drift: 'stale' }],
    },
    {
      change: 'a new space inside a dollar-quoted body',
      shout:
        'CREATE FUNCTION app.shout(t text) RETURNS text LANGUAGE sql AS $body$  SELECT upper(t) $body$',
      drift: [{ name: 'app.shout', kind: 'function', drift: 'stale' }],
    },
  ] as const,
  (row) =>
    test(`the checksum of a statement: ${row.change} is ${row.drift.length === 0 ? 'not drift' : 'drift'}`, async () => {
      await using db = await database();
      const pool = db.pool();
      await new PostgresDeclaration(notes, { name: 'test' }).apply(
        new NodePostgresQueryable(pool, globalThis),
        {
          rows: 'replace',
        },
      );

      const report = await new PostgresDeclaration(
        [
          notes[0],
          'table' in row ? row.table : notes[1],
          'shout' in row ? row.shout : notes[2],
        ],
        { name: 'test' },
      ).drift(new NodePostgresQueryable(pool, globalThis));

      assert.deepEqual(report, {
        drift: row.drift.length === 0 ? 'fits' : 'stale',
        objects: row.drift,
        leftovers: [],
      });
    }),
);

void test.each(
  [
    {
      statement: 'CREATE TEMP TABLE app.t (a int)',
      message: UNREADABLE,
    },
    {
      statement:
        'CREATE TRIGGER app.t AFTER INSERT ON app.runs FOR EACH ROW EXECUTE FUNCTION app.f()',
      message:
        'A trigger takes the schema of its table, so its name has none: ',
    },
    {
      statement:
        'CREATE TRIGGER t AFTER INSERT ON runs FOR EACH ROW EXECUTE FUNCTION app.f()',
      message: 'A declared object needs a schema in its name: ',
    },
    {
      statement:
        'CREATE TRIGGER t AFTER INSERT FOR EACH ROW EXECUTE FUNCTION app.f()',
      message: UNREADABLE,
    },
    {
      statement:
        'CREATE OR REPLACE CONSTRAINT TRIGGER t AFTER INSERT ON app.runs FOR EACH ROW EXECUTE FUNCTION app.f()',
      message: UNREADABLE,
    },
    {
      statement: 'CREATE MATERIALIZED VIEW app.v AS SELECT 1',
      message: UNREADABLE,
    },
    {
      statement: 'INSERT INTO app.t VALUES (1)',
      message: UNREADABLE,
    },
    {
      statement: 'CREATE INDEX CONCURRENTLY ON app.t (a)',
      message: UNREADABLE,
    },
    {
      statement: 'CREATE INDEX ON app.t (a)',
      message: UNREADABLE,
    },
    {
      statement: 'CREATE OR REPLACE TABLE app.t (a int)',
      message: UNREADABLE,
    },
    {
      statement: 'CREATE TABLE IF NOT EXISTS app.t (a int)',
      message: 'A declaration does not use IF NOT EXISTS: ',
    },
    {
      statement: 'CREATE INDEX IF NOT EXISTS i ON app.t (a)',
      message: 'A declaration does not use IF NOT EXISTS: ',
    },
    {
      statement: 'CREATE SCHEMA IF NOT EXISTS app',
      message: 'A declaration does not use IF NOT EXISTS: ',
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
      statement: 'CREATE SCHEMA app AUTHORIZATION someone',
      message: 'A declared schema has only its name: ',
    },
    {
      statement: 'CREATE SCHEMA app CREATE TABLE t (a int)',
      message: 'A declared schema has only its name: ',
    },
    {
      statement: "CREATE TABLE app.t (a text DEFAULT 'x)",
      message: 'A statement of a declaration must close each string: ',
    },
    {
      statement: 'CREATE TABLE app.a (x int); CREATE TABLE app.b (x int)',
      message: 'An element of a declaration holds one statement: ',
    },
    {
      statement: "COMMENT ON TRIGGER t ON app.runs IS 'x'",
      message: UNREADABLE_COMMENT,
    },
    {
      statement: "COMMENT ON TABLE app.runs IS 'x' 'y'",
      message: UNREADABLE_COMMENT,
    },
    {
      statement: 'COMMENT ON TABLE app.runs IS NULL',
      message: 'A declared comment has a text: ',
    },
    {
      statement: "COMMENT ON TABLE runs IS 'x'",
      message: 'A declared object needs a schema in its name: ',
    },
    {
      statement: "COMMENT ON COLUMN runs.id IS 'x'",
      message: 'A declared object needs a schema in its name: ',
    },
  ] as const,
  ({ statement, message }) =>
    test(`the constructor refuses ${statement}, and names the element`, () => {
      assert.throws(
        () => new PostgresDeclaration([statement], { name: 'test' }),
        {
          message: `${message}${statement}`,
        },
      );
    }),
);

test('the constructor refuses two overloads of one function', () => {
  assert.throws(
    () =>
      new PostgresDeclaration(
        [
          'CREATE FUNCTION app.f(a int) RETURNS int LANGUAGE sql AS $$ SELECT a $$',
          'CREATE FUNCTION app.f(a text) RETURNS text LANGUAGE sql AS $$ SELECT a $$',
        ],
        { name: 'test' },
      ),
    { message: 'A declaration names each object once: function app.f' },
  );
});

test('apply with rows replace drops the rows of a stale table and of the declared table that refers to it, and makes an undeclared view on it again', async () => {
  await using db = await database();
  const pool = db.pool();
  await new PostgresDeclaration(
    [
      'CREATE TABLE public.runs (id int PRIMARY KEY)',
      'CREATE TABLE public.cases (run int NOT NULL REFERENCES public.runs (id))',
      'CREATE TABLE public.notes (text text)',
    ],
    { name: 'test' },
  ).apply(new NodePostgresQueryable(pool, globalThis), { rows: 'replace' });
  await pool.query(`INSERT INTO public.runs VALUES (1);
    INSERT INTO public.cases VALUES (1);
    INSERT INTO public.notes VALUES ('kept');
    CREATE VIEW public.run_ids AS SELECT id FROM public.runs`);
  const declaration = new PostgresDeclaration(
    [
      'CREATE TABLE public.runs (id int PRIMARY KEY, name text)',
      'CREATE TABLE public.cases (run int NOT NULL REFERENCES public.runs (id))',
      'CREATE TABLE public.notes (text text)',
    ],
    { name: 'test' },
  );

  await declaration.apply(new NodePostgresQueryable(pool, globalThis), {
    rows: 'replace',
  });

  assert.equal(
    (await declaration.drift(new NodePostgresQueryable(pool, globalThis)))
      .drift,
    'fits',
  );
  assert.deepEqual(
    await rows(
      pool,
      `SELECT (SELECT count(*)::int FROM public.runs) AS runs, (SELECT count(*)::int FROM public.cases) AS cases,
         (SELECT count(*)::int FROM public.notes) AS notes, (SELECT count(*)::int FROM public.run_ids) AS run_ids`,
    ),
    [{ runs: 0, cases: 0, notes: 1, run_ids: 0 }],
  );
});

test('apply with rows keep copies the columns that both tables have: a column that the declaration drops loses its values, and a new one gets its default', async () => {
  await using db = await database();
  const pool = db.pool();
  await new PostgresDeclaration(
    [
      'CREATE TABLE public.runs (id int PRIMARY KEY, name text NOT NULL, legacy text)',
    ],
    { name: 'test' },
  ).apply(new NodePostgresQueryable(pool, globalThis), { rows: 'replace' });
  await pool.query(
    "INSERT INTO public.runs VALUES (2, 'nightly', 'old'), (1, 'hourly', 'old')",
  );

  await new PostgresDeclaration(
    [
      "CREATE TABLE public.runs (id int PRIMARY KEY, name text NOT NULL, status text NOT NULL DEFAULT 'done')",
    ],
    { name: 'test' },
  ).apply(new NodePostgresQueryable(pool, globalThis), { rows: 'keep' });

  assert.deepEqual(await rows(pool, 'SELECT * FROM public.runs ORDER BY id'), [
    { id: 1, name: 'hourly', status: 'done' },
    { id: 2, name: 'nightly', status: 'done' },
  ]);
});

test('after apply with rows keep, the names that the database gives are those of a new database', async () => {
  await using db = await database();
  const pool = db.pool();
  await new PostgresDeclaration(
    ['CREATE TABLE public.runs (id bigserial PRIMARY KEY, code text UNIQUE)'],
    { name: 'test' },
  ).apply(new NodePostgresQueryable(pool, globalThis), { rows: 'replace' });
  await pool.query("INSERT INTO public.runs (code) VALUES ('a')");

  await new PostgresDeclaration(
    [
      'CREATE TABLE public.runs (id bigserial PRIMARY KEY, code text UNIQUE, name text)',
    ],
    { name: 'test' },
  ).apply(new NodePostgresQueryable(pool, globalThis), { rows: 'keep' });

  assert.deepEqual(await relations(pool, 'public'), [
    { name: 'runs', kind: 'r' },
    { name: 'runs_code_key', kind: 'i' },
    { name: 'runs_id_seq', kind: 'S' },
    { name: 'runs_pkey', kind: 'i' },
    { name: 'zukhruf_schema_drift', kind: 'r' },
    { name: 'zukhruf_schema_drift_pkey', kind: 'i' },
  ]);
});

test('apply with rows keep makes again an undeclared view and a foreign key of an undeclared table, and not an index or a trigger on the table that the declaration does not name', async () => {
  await using db = await database();
  const pool = db.pool();
  await new PostgresDeclaration(
    ['CREATE TABLE public.runs (id int PRIMARY KEY, name text NOT NULL)'],
    { name: 'test' },
  ).apply(new NodePostgresQueryable(pool, globalThis), { rows: 'replace' });
  await pool.query(`INSERT INTO public.runs VALUES (1, 'nightly');
    CREATE TABLE public.cases (run int NOT NULL CONSTRAINT cases_run REFERENCES public.runs (id));
    INSERT INTO public.cases VALUES (1);
    CREATE VIEW public.run_names AS SELECT name FROM public.runs;
    CREATE VIEW public.loud_run_names AS SELECT upper(name) AS name FROM public.run_names;
    CREATE INDEX runs_by_name ON public.runs (name);
    CREATE TABLE public.written (name text);
    CREATE FUNCTION public.remember() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN INSERT INTO public.written VALUES (NEW.name); RETURN NEW; END $$;
    CREATE TRIGGER runs_written AFTER INSERT ON public.runs FOR EACH ROW EXECUTE FUNCTION public.remember()`);

  await new PostgresDeclaration(
    [
      'CREATE TABLE public.runs (id int PRIMARY KEY, name text NOT NULL, status text)',
    ],
    { name: 'test' },
  ).apply(new NodePostgresQueryable(pool, globalThis), { rows: 'keep' });

  await pool.query("INSERT INTO public.runs VALUES (2, 'hourly')");
  assert.deepEqual(
    await rows(pool, 'SELECT name FROM public.loud_run_names ORDER BY name'),
    [{ name: 'HOURLY' }, { name: 'NIGHTLY' }],
  );
  assert.deepEqual(await rows(pool, 'SELECT name FROM public.written'), []);
  assert.deepEqual(await attached(pool, 'runs'), {
    indexes: [{ name: 'runs_pkey' }],
    triggers: [],
  });
  await assert.rejects(pool.query('INSERT INTO public.cases VALUES (9)'), {
    code: '23503',
    constraint: 'cases_run',
  });
});

// The indexes and the triggers of a table, as the catalog names them.
async function attached(pool: Pool, table: string): Promise<unknown> {
  return {
    indexes: await rows(
      pool,
      `SELECT indexname AS name FROM pg_indexes WHERE schemaname = 'public' AND tablename = '${table}' ORDER BY indexname`,
    ),
    triggers: await rows(
      pool,
      `SELECT tgname AS name FROM pg_trigger WHERE tgrelid = 'public.${table}'::regclass AND NOT tgisinternal ORDER BY tgname`,
    ),
  };
}

const chats = [
  'CREATE TABLE public.chats (id int PRIMARY KEY, "userId" text NOT NULL)',
  'CREATE INDEX "idx_chats_userId" ON public.chats ("userId")',
] as const;

void test.each(['keep', 'replace'] as const, (rowsOption) =>
  test(`apply with rows ${rowsOption} drops an index and a trigger that a person made on a declared table, keeps the declared trigger and the rows, and the drift fits`, async () => {
    await using db = await database();
    const pool = db.pool();
    const declaration = new PostgresDeclaration(
      [
        ...chats,
        'CREATE TABLE public.written ("userId" text)',
        'CREATE FUNCTION public.remember() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN INSERT INTO public.written VALUES (NEW."userId"); RETURN NEW; END $$',
        'CREATE TRIGGER chats_written AFTER INSERT ON public.chats FOR EACH ROW EXECUTE FUNCTION public.remember()',
      ],
      { name: 'test' },
    );
    await declaration.apply(new NodePostgresQueryable(pool, globalThis), {
      rows: 'replace',
    });
    await pool.query(`INSERT INTO public.chats VALUES (1, 'a'), (2, 'b');
      CREATE INDEX "idx_old_chats_userId" ON public.chats ("userId");
      CREATE FUNCTION public.refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE 'refused'; END $$;
      CREATE TRIGGER chats_refused BEFORE INSERT ON public.chats FOR EACH ROW EXECUTE FUNCTION public.refuse()`);

    await declaration.apply(new NodePostgresQueryable(pool, globalThis), {
      rows: rowsOption,
    });
    await pool.query("INSERT INTO public.chats VALUES (3, 'c')");

    assert.deepEqual(await attached(pool, 'chats'), {
      indexes: [{ name: 'chats_pkey' }, { name: 'idx_chats_userId' }],
      triggers: [{ name: 'chats_written' }],
    });
    assert.deepEqual(
      await rows(pool, 'SELECT id, "userId" FROM public.chats ORDER BY id'),
      [
        { id: 1, userId: 'a' },
        { id: 2, userId: 'b' },
        { id: 3, userId: 'c' },
      ],
    );
    assert.deepEqual(await rows(pool, 'SELECT "userId" FROM public.written'), [
      { userId: 'a' },
      { userId: 'b' },
      { userId: 'c' },
    ]);
    assert.equal(
      (await declaration.drift(new NodePostgresQueryable(pool, globalThis)))
        .drift,
      'fits',
    );
  }),
);

void test.each(['keep', 'replace'] as const, (rowsOption) =>
  test(`apply with rows ${rowsOption} drops a trigger that a person made on a declared view, and one with the name of a declared trigger on another declared table`, async () => {
    await using db = await database();
    const pool = db.pool();
    const declaration = new PostgresDeclaration(
      [
        ...chats,
        'CREATE TABLE public.notes (id int PRIMARY KEY)',
        'CREATE VIEW public.chat_users AS SELECT DISTINCT id, "userId" FROM public.chats',
        "CREATE FUNCTION public.refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE 'refused'; END $$",
        'CREATE TRIGGER refused BEFORE INSERT ON public.notes FOR EACH ROW WHEN (NEW.id < 0) EXECUTE FUNCTION public.refuse()',
      ],
      { name: 'test' },
    );
    await declaration.apply(new NodePostgresQueryable(pool, globalThis), {
      rows: 'replace',
    });
    await pool.query(`CREATE FUNCTION public.insert_chat() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN INSERT INTO public.chats VALUES (NEW.id, NEW."userId"); RETURN NEW; END $$;
      CREATE TRIGGER chat_users_insert INSTEAD OF INSERT ON public.chat_users FOR EACH ROW EXECUTE FUNCTION public.insert_chat();
      CREATE TRIGGER refused BEFORE INSERT ON public.chats FOR EACH ROW EXECUTE FUNCTION public.refuse()`);

    await declaration.apply(new NodePostgresQueryable(pool, globalThis), {
      rows: rowsOption,
    });

    assert.deepEqual(
      await rows(
        pool,
        "SELECT tgrelid::regclass::text AS relation, tgname AS name FROM pg_trigger WHERE tgrelid IN ('public.chats'::regclass, 'public.notes'::regclass, 'public.chat_users'::regclass) AND NOT tgisinternal ORDER BY 1, 2",
      ),
      [{ relation: 'notes', name: 'refused' }],
    );
    await assert.rejects(
      pool.query("INSERT INTO public.chat_users VALUES (1, 'a')"),
      { message: /cannot insert into view "chat_users"/ },
    );
    assert.equal(
      (await declaration.drift(new NodePostgresQueryable(pool, globalThis)))
        .drift,
      'fits',
    );
  }),
);

test('apply keeps the internal triggers of a foreign key and of a deferrable unique constraint between declared tables, so both still enforce', async () => {
  await using db = await database();
  const pool = db.pool();
  const declaration = new PostgresDeclaration(
    [
      'CREATE TABLE public.users (id int PRIMARY KEY)',
      'CREATE TABLE public.chats (id int PRIMARY KEY, "userId" int NOT NULL REFERENCES public.users (id), code text UNIQUE DEFERRABLE)',
    ],
    { name: 'test' },
  );
  await declaration.apply(new NodePostgresQueryable(pool, globalThis), {
    rows: 'replace',
  });
  const internal = () =>
    rows(
      pool,
      "SELECT count(*)::int AS count FROM pg_trigger WHERE tgrelid IN ('public.users'::regclass, 'public.chats'::regclass) AND tgisinternal",
    );
  const before = await internal();

  await declaration.apply(new NodePostgresQueryable(pool, globalThis), {
    rows: 'keep',
  });

  assert.deepEqual(await internal(), before);
  await assert.rejects(
    pool.query("INSERT INTO public.chats VALUES (1, 9, 'a')"),
    {
      code: '23503',
    },
  );
  await pool.query('INSERT INTO public.users VALUES (9)');
  await assert.rejects(
    pool.query("INSERT INTO public.chats VALUES (1, 9, 'a'), (2, 9, 'a')"),
    { code: '23505' },
  );
});

test('apply keeps the trigger that a partition of a declared table gets from its declared trigger', async () => {
  await using db = await database();
  const pool = db.pool();
  const declaration = new PostgresDeclaration(
    [
      'CREATE TABLE public.events (id int NOT NULL, at date NOT NULL) PARTITION BY RANGE (at)',
      "CREATE TABLE public.events_2026 PARTITION OF public.events FOR VALUES FROM ('2026-01-01') TO ('2027-01-01')",
      'CREATE TABLE public.written (id int)',
      'CREATE FUNCTION public.remember() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN INSERT INTO public.written VALUES (NEW.id); RETURN NEW; END $$',
      'CREATE TRIGGER events_written AFTER INSERT ON public.events FOR EACH ROW EXECUTE FUNCTION public.remember()',
    ],
    { name: 'test' },
  );
  await declaration.apply(new NodePostgresQueryable(pool, globalThis), {
    rows: 'replace',
  });

  await declaration.apply(new NodePostgresQueryable(pool, globalThis), {
    rows: 'keep',
  });
  await pool.query("INSERT INTO public.events VALUES (1, '2026-06-01')");

  assert.deepEqual(await rows(pool, 'SELECT id FROM public.written'), [
    { id: 1 },
  ]);
  assert.equal(
    (await declaration.drift(new NodePostgresQueryable(pool, globalThis)))
      .drift,
    'fits',
  );
});

test('apply keeps an index and a trigger on a table that the declaration does not name, and a view on a declared table', async () => {
  await using db = await database();
  const pool = db.pool();
  const declaration = new PostgresDeclaration(chats, { name: 'test' });
  await declaration.apply(new NodePostgresQueryable(pool, globalThis), {
    rows: 'replace',
  });
  await pool.query(`CREATE TABLE public.notes (id int PRIMARY KEY, body text);
    CREATE INDEX notes_by_body ON public.notes (body);
    CREATE FUNCTION public.refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE 'refused'; END $$;
    CREATE TRIGGER notes_refused BEFORE INSERT ON public.notes FOR EACH ROW EXECUTE FUNCTION public.refuse();
    CREATE VIEW public.chat_users AS SELECT "userId" FROM public.chats;
    CREATE INDEX "idx_old_chats_userId" ON public.chats ("userId")`);

  await declaration.apply(new NodePostgresQueryable(pool, globalThis), {
    rows: 'keep',
  });

  assert.deepEqual(await attached(pool, 'notes'), {
    indexes: [{ name: 'notes_by_body' }, { name: 'notes_pkey' }],
    triggers: [{ name: 'notes_refused' }],
  });
  assert.deepEqual(
    await rows(pool, "SELECT to_regclass('public.chat_users')::text AS view"),
    [{ view: 'chat_users' }],
  );
});

test('apply keeps the constraints that the CREATE TABLE of a declared table makes, and their indexes, when it drops an index that a person made', async () => {
  await using db = await database();
  const pool = db.pool();
  const declaration = new PostgresDeclaration(
    [
      'CREATE TABLE public.users (id int PRIMARY KEY)',
      'CREATE TABLE public.chats (id int PRIMARY KEY, "userId" int NOT NULL REFERENCES public.users (id), code text UNIQUE, CONSTRAINT positive CHECK (id > 0))',
    ],
    { name: 'test' },
  );
  await declaration.apply(new NodePostgresQueryable(pool, globalThis), {
    rows: 'replace',
  });
  await pool.query('CREATE INDEX chats_by_user ON public.chats ("userId")');

  await declaration.apply(new NodePostgresQueryable(pool, globalThis), {
    rows: 'keep',
  });

  assert.deepEqual(
    await rows(
      pool,
      "SELECT conname AS name, contype AS type FROM pg_constraint WHERE conrelid = 'public.chats'::regclass AND contype <> 'n' ORDER BY conname",
    ),
    [
      { name: 'chats_code_key', type: 'u' },
      { name: 'chats_pkey', type: 'p' },
      { name: 'chats_userId_fkey', type: 'f' },
      { name: 'positive', type: 'c' },
    ],
  );
  assert.deepEqual(await attached(pool, 'chats'), {
    indexes: [{ name: 'chats_code_key' }, { name: 'chats_pkey' }],
    triggers: [],
  });
});

test('apply with rows keep keeps the stored identity values, and the next insert gets a larger id', async () => {
  await using db = await database();
  const pool = db.pool();
  await new PostgresDeclaration(
    [
      'CREATE TABLE public.runs (id int GENERATED ALWAYS AS IDENTITY PRIMARY KEY, name text NOT NULL)',
    ],
    { name: 'test' },
  ).apply(new NodePostgresQueryable(pool, globalThis), { rows: 'replace' });
  await pool.query(`INSERT INTO public.runs (name) VALUES ('a'), ('b'), ('c');
    DELETE FROM public.runs WHERE name = 'a'`);

  await new PostgresDeclaration(
    [
      'CREATE TABLE public.runs (id int GENERATED ALWAYS AS IDENTITY PRIMARY KEY, name text NOT NULL, status text)',
    ],
    { name: 'test' },
  ).apply(new NodePostgresQueryable(pool, globalThis), { rows: 'keep' });
  await pool.query("INSERT INTO public.runs (name) VALUES ('d')");

  assert.deepEqual(
    await rows(pool, 'SELECT id, name FROM public.runs ORDER BY id'),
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
      const pool = db.pool();
      await new PostgresDeclaration(['CREATE SEQUENCE public.numbers'], {
        name: 'test',
      }).apply(new NodePostgresQueryable(pool, globalThis), {
        rows: 'replace',
      });
      await pool.query(
        "SELECT nextval('public.numbers') FROM generate_series(1, 5)",
      );

      await new PostgresDeclaration(
        ['CREATE SEQUENCE public.numbers INCREMENT BY 2'],
        { name: 'test' },
      ).apply(new NodePostgresQueryable(pool, globalThis), { rows: row.rows });

      assert.deepEqual(
        await rows(pool, "SELECT nextval('public.numbers')::text AS next"),
        [{ next: row.next }],
      );
    }),
);

test('a stale view and a stale function are made from their new statements', async () => {
  await using db = await database();
  const pool = db.pool();
  await new PostgresDeclaration(
    [
      'CREATE VIEW public.answer AS SELECT 1 AS value',
      'CREATE FUNCTION public.twice(a int) RETURNS int LANGUAGE sql AS $$ SELECT a * 2 $$',
    ],
    { name: 'test' },
  ).apply(new NodePostgresQueryable(pool, globalThis), { rows: 'replace' });
  await pool.query(
    'CREATE VIEW public.answers AS SELECT value FROM public.answer',
  );
  const declaration = new PostgresDeclaration(
    [
      'CREATE VIEW public.answer AS SELECT 42 AS value',
      'CREATE FUNCTION public.twice(a int) RETURNS int LANGUAGE sql AS $$ SELECT a + a + 1 $$',
    ],
    { name: 'test' },
  );

  await declaration.apply(new NodePostgresQueryable(pool, globalThis), {
    rows: 'keep',
  });

  assert.equal(
    (await declaration.drift(new NodePostgresQueryable(pool, globalThis)))
      .drift,
    'fits',
  );
  assert.deepEqual(
    await rows(
      pool,
      'SELECT (SELECT value FROM public.answers) AS view, public.twice(2) AS function',
    ),
    [{ view: 42, function: 5 }],
  );
});

test('a stored row that does not fit the declared table makes apply fail with the error of the database, and the database stays as it was', async () => {
  await using db = await database();
  const pool = db.pool();
  await new PostgresDeclaration(
    ['CREATE TABLE public.runs (id int PRIMARY KEY, name text)'],
    { name: 'test' },
  ).apply(new NodePostgresQueryable(pool, globalThis), { rows: 'replace' });
  await pool.query('INSERT INTO public.runs VALUES (1, NULL)');
  const declaration = new PostgresDeclaration(
    [
      'CREATE TABLE public.runs (id int PRIMARY KEY, name text NOT NULL)',
      'CREATE INDEX runs_by_name ON public.runs (name)',
    ],
    { name: 'test' },
  );

  await assert.rejects(
    declaration.apply(new NodePostgresQueryable(pool, globalThis), {
      rows: 'keep',
    }),
    {
      sqlState: '23502',
    },
  );

  assert.deepEqual(
    await declaration.drift(new NodePostgresQueryable(pool, globalThis)),
    {
      drift: 'stale',
      objects: [
        { name: 'public.runs', kind: 'table', drift: 'stale' },
        { name: 'public.runs_by_name', kind: 'index', drift: 'missing' },
      ],
      leftovers: [],
    },
  );
  assert.deepEqual(await rows(pool, 'SELECT * FROM public.runs'), [
    { id: 1, name: null },
  ]);
});

test('two applies at the same time on a stale database end with one rebuild and the drift fits', async () => {
  await using db = await database();
  const pool = db.pool();
  await pool.query(`CREATE TABLE public.runs (id int PRIMARY KEY);
    INSERT INTO public.runs SELECT generate_series(1, 1000);
    CREATE TABLE public.made (tag text);
    CREATE FUNCTION public.count_made() RETURNS event_trigger LANGUAGE plpgsql AS $$
      BEGIN INSERT INTO public.made SELECT command_tag FROM pg_event_trigger_ddl_commands() WHERE command_tag = 'CREATE TABLE'; END $$;
    CREATE EVENT TRIGGER count_made ON ddl_command_end EXECUTE FUNCTION public.count_made()`);
  const declaration = new PostgresDeclaration(
    ['CREATE TABLE public.runs (id int PRIMARY KEY, name text)'],
    { name: 'test' },
  );

  await Promise.all([
    declaration.apply(new NodePostgresQueryable(pool, globalThis), {
      rows: 'keep',
    }),
    declaration.apply(new NodePostgresQueryable(pool, globalThis), {
      rows: 'keep',
    }),
  ]);

  assert.equal(
    (await declaration.drift(new NodePostgresQueryable(pool, globalThis)))
      .drift,
    'fits',
  );
  assert.deepEqual(
    await rows(
      pool,
      `SELECT (SELECT count(*)::int FROM public.runs) AS runs,
         (SELECT count(*)::int FROM public.made) - 1 AS rebuilds`,
    ),
    [{ runs: 1000, rebuilds: 1 }],
  );
});

test('apply with no rows throws TypeError and changes nothing', async () => {
  await using db = await database();
  const pool = db.pool();
  const declaration = new PostgresDeclaration(
    ['CREATE TABLE public.runs (id int PRIMARY KEY)'],
    { name: 'test' },
  );

  await assert.rejects(
    // @ts-expect-error -- a JavaScript caller can leave rows out.
    declaration.apply(new NodePostgresQueryable(pool, globalThis), {}),
    {
      name: 'TypeError',
      message:
        "apply needs rows: 'replace' or 'keep'. It has no default. It got undefined.",
    },
  );
  assert.equal(
    (await declaration.drift(new NodePostgresQueryable(pool, globalThis)))
      .drift,
    'missing',
  );
});

// The key of the lock of the package, as ADR 0014 gives it: the first 8 bytes
// of the SHA-256 of '@zukhruf/schema-drift', as a signed bigint.
const lockOfThePackage = BigInt.asIntN(
  64,
  BigInt(`0x${hash('sha256', '@zukhruf/schema-drift').slice(0, 16)}`),
).toString();

test('apply waits while another transaction holds the lock of the package', async (t) => {
  await using db = await database();
  const pool = db.pool();
  const holder = await pool.connect();
  try {
    await holder.query('BEGIN');
    await holder.query('SELECT pg_advisory_xact_lock($1)', [lockOfThePackage]);
    const declaration = new PostgresDeclaration(
      ['CREATE TABLE public.runs (id int PRIMARY KEY)'],
      { name: 'test' },
    );

    const applied = declaration.apply(
      new NodePostgresQueryable(pool, globalThis),
      {
        rows: 'replace',
      },
    );
    await waitFor(
      async () => {
        assert.deepEqual(
          await rows(
            pool,
            "SELECT count(*)::int AS waiting FROM pg_locks WHERE locktype = 'advisory' AND NOT granted",
          ),
          [{ waiting: 1 }],
        );
      },
      { signal: t.signal },
    );
    assert.equal(
      (await declaration.drift(new NodePostgresQueryable(pool, globalThis)))
        .drift,
      'missing',
    );
    await holder.query('ROLLBACK');
    await applied;

    assert.equal(
      (await declaration.drift(new NodePostgresQueryable(pool, globalThis)))
        .drift,
      'fits',
    );
  } finally {
    holder.release();
  }
});

test('check does not wait while another transaction holds the lock of the package', async () => {
  await using db = await database();
  const pool = db.pool();
  const holder = await pool.connect();
  try {
    await holder.query('BEGIN');
    await holder.query('SELECT pg_advisory_xact_lock($1)', [lockOfThePackage]);
    const declaration = new PostgresDeclaration(
      ['CREATE TABLE public.runs (id int PRIMARY KEY)'],
      { name: 'test' },
    );
    // A wait on a lock ends with 55P03 after lock_timeout, so a check that
    // waited would fail here instead of holding the test open.
    const checking = db.pool({ options: '-c lock_timeout=2s' });

    await assert.rejects(
      declaration.check(new NodePostgresQueryable(checking, globalThis)),
      SchemaDriftError,
    );
  } finally {
    await holder.query('ROLLBACK');
    holder.release();
  }
});

// The pool through NodePostgresQueryable, which honors the signal of each
// query, seen by the host: it keeps the signal of each query, each statement
// that ran, and the begin of each transaction.
const honoring = (pool: Pool, afterSent: (sql: string) => void = () => {}) => {
  const signals: (AbortSignal | undefined)[] = [];
  const sent: string[] = [];
  const watch = (on: PostgresQueryable): PostgresQueryable => ({
    query: async (sql, parameters, options) => {
      signals.push(options?.signal);
      const rows = await on.query(sql, parameters, options);
      sent.push(sql);
      afterSent(sql);
      return rows;
    },
    transaction: (work, options) =>
      on.transaction((transaction) => {
        sent.push('BEGIN');
        return work(watch(transaction));
      }, options),
  });
  return {
    session: watch(new NodePostgresQueryable(pool, globalThis)),
    signals,
    sent,
  };
};

void test.each(
  [
    [
      'drift',
      (
        declaration: PostgresDeclaration,
        on: PostgresQueryable,
        signal: AbortSignal,
      ) => declaration.drift(on, { signal }),
    ],
    [
      'check',
      (
        declaration: PostgresDeclaration,
        on: PostgresQueryable,
        signal: AbortSignal,
      ) => declaration.check(on, { signal }),
    ],
    [
      'apply',
      (
        declaration: PostgresDeclaration,
        on: PostgresQueryable,
        signal: AbortSignal,
      ) => declaration.apply(on, { rows: 'replace', signal }),
    ],
  ] as const,
  ([name, run]) =>
    test(`${name} with an aborted signal rejects with its reason and sends no statement`, async () => {
      await using db = await database();
      const pool = db.pool();
      const host = honoring(pool);
      const declaration = new PostgresDeclaration(
        ['CREATE TABLE public.runs (id int PRIMARY KEY)'],
        { name: 'test' },
      );
      const reason = new Error('the host stops');

      await assert.rejects(
        run(declaration, host.session, AbortSignal.abort(reason)),
        (error) => error === reason,
      );

      assert.deepEqual(host.sent, []);
      assert.deepEqual(await relations(pool, 'public'), []);
    }),
);

test('a signal that aborts while apply makes the objects rejects apply with its reason, and the transaction leaves nothing applied', async () => {
  await using db = await database();
  const pool = db.pool();
  const controller = new AbortController();
  const reason = new Error('the host stops');
  const host = honoring(pool, (sql) => {
    if (sql.startsWith('CREATE TABLE public.runs')) controller.abort(reason);
  });
  const declaration = new PostgresDeclaration(
    [
      'CREATE TABLE public.runs (id int PRIMARY KEY)',
      'CREATE TABLE public.steps (id int PRIMARY KEY)',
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

  assert.deepEqual(await relations(pool, 'public'), []);
});

test('drift, check and apply give their signal to each query they send: the apply of a new database, the apply that keeps the rows of a stale table, and the check after it', async () => {
  await using db = await database();
  const pool = db.pool();
  const host = honoring(pool);
  const { signal } = new AbortController();
  const made = new PostgresDeclaration(
    [
      'CREATE TABLE public.runs (id int PRIMARY KEY)',
      'CREATE INDEX runs_by_id ON public.runs (id)',
      'CREATE VIEW public.run_ids AS SELECT id FROM public.runs',
    ],
    { name: 'test' },
  );
  const changed = new PostgresDeclaration(
    [
      'CREATE TABLE public.runs (id int PRIMARY KEY, name text)',
      'CREATE INDEX runs_by_id ON public.runs (id)',
      'CREATE VIEW public.run_ids AS SELECT id FROM public.runs',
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
  const declaration = new PostgresDeclaration(given, { name: 'test' });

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

test("a declaration that composes another package's statements applies them so that the other package's own check passes, as a declaration written out by hand does", async () => {
  await using db = await database();
  const pool = db.pool();
  const store = new PostgresDeclaration(
    [
      'CREATE TABLE app.checkpoints (id text PRIMARY KEY, body jsonb NOT NULL)',
      'CREATE INDEX checkpoints_by_body ON app.checkpoints (body)',
    ],
    { name: 'test', ledgerSchema: 'app' },
  );
  const warehouse = new PostgresDeclaration(
    [
      'CREATE SCHEMA app',
      'CREATE TABLE app.runs (id int PRIMARY KEY)',
      ...store.statements,
    ],
    { name: 'test', ledgerSchema: 'app' },
  );
  const byHand = new PostgresDeclaration(
    [
      'CREATE SCHEMA app',
      'CREATE TABLE app.runs (id int PRIMARY KEY)',
      'CREATE TABLE app.checkpoints (id text PRIMARY KEY, body jsonb NOT NULL)',
      'CREATE INDEX checkpoints_by_body ON app.checkpoints (body)',
    ],
    { name: 'test', ledgerSchema: 'app' },
  );

  const before = await warehouse.drift(
    new NodePostgresQueryable(pool, globalThis),
  );
  await warehouse.apply(new NodePostgresQueryable(pool, globalThis), {
    rows: 'replace',
  });

  assert.deepEqual(before, {
    drift: 'missing',
    objects: [
      { name: 'app', kind: 'schema', drift: 'missing' },
      { name: 'app.runs', kind: 'table', drift: 'missing' },
      { name: 'app.checkpoints', kind: 'table', drift: 'missing' },
      { name: 'app.checkpoints_by_body', kind: 'index', drift: 'missing' },
    ],
    leftovers: [],
  });
  await store.check(new NodePostgresQueryable(pool, globalThis));
  assert.deepEqual(
    await byHand.drift(new NodePostgresQueryable(pool, globalThis)),
    {
      drift: 'fits',
      objects: [],
      leftovers: [],
    },
  );
});

test('a declaration that composes two declarations of one object is refused by the constructor', () => {
  const store = new PostgresDeclaration(
    ['CREATE TABLE app.checkpoints (id text PRIMARY KEY)'],
    { name: 'test' },
  );
  const other = new PostgresDeclaration(
    ['CREATE TABLE app.checkpoints (id int PRIMARY KEY)'],
    { name: 'test' },
  );

  assert.throws(
    () =>
      new PostgresDeclaration(
        ['CREATE SCHEMA app', ...store.statements, ...other.statements],
        { name: 'test' },
      ),
    { message: 'A declaration names each object once: table app.checkpoints' },
  );
});

// Each comment of the database, by the words of pg_describe_object, which
// leaves out the schema public of the search path.
async function descriptions(pool: Pool): Promise<unknown[]> {
  return rows(
    pool,
    `SELECT pg_describe_object(classoid, objoid, objsubid) AS object, description FROM pg_description
     WHERE objoid >= 16384 ORDER BY 1`,
  );
}

const commented = [
  'CREATE SCHEMA app',
  "COMMENT ON SCHEMA app IS 'The objects of the app.'",
  'CREATE TABLE app.runs (id int PRIMARY KEY, name text NOT NULL)',
  "COMMENT ON TABLE app.runs IS 'One row for each run.'",
  "COMMENT ON COLUMN app.runs.name IS 'The name the host gave.'",
  'CREATE INDEX runs_by_name ON app.runs (name)',
  'COMMENT ON INDEX app.runs_by_name IS $$Finds a run by its name.$$',
  'CREATE VIEW app.run_names AS SELECT name FROM app.runs',
  "COMMENT ON VIEW app.run_names IS 'The names of the runs.'",
  "COMMENT ON COLUMN app.run_names.name IS 'A name of a run.'",
  'CREATE SEQUENCE app.numbers',
  "COMMENT ON SEQUENCE app.numbers IS 'Numbers the runs.'",
  'CREATE FUNCTION app.twice(a int) RETURNS int LANGUAGE sql AS $$ SELECT a * 2 $$',
  "COMMENT ON FUNCTION app.twice(int) IS 'Doubles a number.'",
  'CREATE PROCEDURE app.forget() LANGUAGE sql AS $$ DELETE FROM app.runs $$',
  "COMMENT ON PROCEDURE app.forget IS 'Forgets each run.'",
] as const;

const commentedDescriptions = [
  {
    object: 'column name of table app.runs',
    description: 'The name the host gave.',
  },
  {
    object: 'column name of view app.run_names',
    description: 'A name of a run.',
  },
  // pg_describe_object says function for a procedure too.
  { object: 'function app.forget()', description: 'Forgets each run.' },
  { object: 'function app.twice(integer)', description: 'Doubles a number.' },
  { object: 'index app.runs_by_name', description: 'Finds a run by its name.' },

  { object: 'schema app', description: 'The objects of the app.' },
  { object: 'sequence app.numbers', description: 'Numbers the runs.' },
  { object: 'table app.runs', description: 'One row for each run.' },
  { object: 'view app.run_names', description: 'The names of the runs.' },
];

test('a new database has none of the comments of a declaration, and apply writes each comment of a schema, a table, a column, an index, a view, a sequence, a function and a procedure', async () => {
  await using db = await database();
  const pool = db.pool();
  const declaration = new PostgresDeclaration(commented, {
    name: 'test',
    ledgerSchema: 'app',
  });

  const before = await declaration.drift(
    new NodePostgresQueryable(pool, globalThis),
  );
  await declaration.apply(new NodePostgresQueryable(pool, globalThis), {
    rows: 'replace',
  });

  assert.deepEqual(
    before.objects.filter(({ kind }) => kind === 'comment'),
    [
      { name: 'schema app', kind: 'comment', drift: 'missing' },
      { name: 'table app.runs', kind: 'comment', drift: 'missing' },
      { name: 'column app.runs.name', kind: 'comment', drift: 'missing' },
      { name: 'index app.runs_by_name', kind: 'comment', drift: 'missing' },
      { name: 'view app.run_names', kind: 'comment', drift: 'missing' },
      { name: 'column app.run_names.name', kind: 'comment', drift: 'missing' },
      { name: 'sequence app.numbers', kind: 'comment', drift: 'missing' },
      { name: 'function app.twice', kind: 'comment', drift: 'missing' },
      { name: 'procedure app.forget', kind: 'comment', drift: 'missing' },
    ],
  );
  assert.equal(before.drift, 'missing');
  assert.deepEqual(
    await declaration.drift(new NodePostgresQueryable(pool, globalThis)),
    {
      drift: 'fits',
      objects: [],
      leftovers: [],
    },
  );
  assert.deepEqual(await descriptions(pool), commentedDescriptions);
});

test('a changed comment makes only the comment stale, and apply with rows keep writes the new text without a rebuild of its table', async () => {
  await using db = await database();
  const pool = db.pool();
  await new PostgresDeclaration(
    [
      'CREATE TABLE public.runs (id int PRIMARY KEY)',
      "COMMENT ON TABLE public.runs IS 'Runs.'",
    ],
    { name: 'test' },
  ).apply(new NodePostgresQueryable(pool, globalThis), { rows: 'replace' });
  await pool.query('INSERT INTO public.runs VALUES (1), (2)');
  // A rebuild makes the table again, under a new oid.
  const tableOid = "SELECT 'public.runs'::regclass::oid::text AS oid";
  const oidBefore = await rows(pool, tableOid);
  const declaration = new PostgresDeclaration(
    [
      'CREATE TABLE public.runs (id int PRIMARY KEY)',
      "COMMENT ON TABLE public.runs IS 'One row for each run.'",
    ],
    { name: 'test' },
  );

  const before = await declaration.drift(
    new NodePostgresQueryable(pool, globalThis),
  );
  await declaration.apply(new NodePostgresQueryable(pool, globalThis), {
    rows: 'keep',
  });

  assert.deepEqual(before, {
    drift: 'stale',
    objects: [{ name: 'table public.runs', kind: 'comment', drift: 'stale' }],
    leftovers: [],
  });
  assert.equal(
    (await declaration.drift(new NodePostgresQueryable(pool, globalThis)))
      .drift,
    'fits',
  );
  assert.deepEqual(await rows(pool, tableOid), oidBefore);
  assert.deepEqual(await rows(pool, 'SELECT id FROM public.runs ORDER BY id'), [
    { id: 1 },
    { id: 2 },
  ]);
  assert.deepEqual(await descriptions(pool), [
    { object: 'table runs', description: 'One row for each run.' },
  ]);
});

void test.each(['keep', 'replace'] as const, (rowsOption) =>
  test(`a stale table that apply with rows ${rowsOption} makes again gets the declared comments of the table, its columns and its index again, though their ledger rows fit`, async () => {
    await using db = await database();
    const pool = db.pool();
    const comments = [
      "COMMENT ON TABLE public.runs IS 'One row for each run.'",
      "COMMENT ON COLUMN public.runs.name IS 'The name the host gave.'",
      'CREATE INDEX runs_by_name ON public.runs (name)',
      "COMMENT ON INDEX public.runs_by_name IS 'Finds a run by its name.'",
    ];
    await new PostgresDeclaration(
      ['CREATE TABLE public.runs (id int PRIMARY KEY, name text)', ...comments],
      { name: 'test' },
    ).apply(new NodePostgresQueryable(pool, globalThis), { rows: 'replace' });
    const declaration = new PostgresDeclaration(
      [
        'CREATE TABLE public.runs (id int PRIMARY KEY, name text, status text)',
        ...comments,
      ],
      { name: 'test' },
    );

    await declaration.apply(new NodePostgresQueryable(pool, globalThis), {
      rows: rowsOption,
    });

    assert.deepEqual(
      await declaration.drift(new NodePostgresQueryable(pool, globalThis)),
      {
        drift: 'fits',
        objects: [],
        leftovers: [],
      },
    );
    assert.deepEqual(await descriptions(pool), [
      {
        object: 'column name of table runs',
        description: 'The name the host gave.',
      },
      {
        object: 'index runs_by_name',
        description: 'Finds a run by its name.',
      },
      { object: 'table runs', description: 'One row for each run.' },
    ]);
  }),
);

test('a comment that a person removes by hand is missing, and apply writes it again', async () => {
  await using db = await database();
  const pool = db.pool();
  const declaration = new PostgresDeclaration(
    [
      'CREATE TABLE public.runs (id int PRIMARY KEY)',
      "COMMENT ON TABLE public.runs IS 'One row for each run.'",
      "COMMENT ON COLUMN public.runs.id IS 'The number of the run.'",
    ],
    { name: 'test' },
  );
  await declaration.apply(new NodePostgresQueryable(pool, globalThis), {
    rows: 'replace',
  });
  await pool.query('COMMENT ON COLUMN public.runs.id IS NULL');

  const before = await declaration.drift(
    new NodePostgresQueryable(pool, globalThis),
  );
  await declaration.apply(new NodePostgresQueryable(pool, globalThis), {
    rows: 'keep',
  });

  assert.deepEqual(before, {
    drift: 'stale',
    objects: [
      { name: 'column public.runs.id', kind: 'comment', drift: 'missing' },
    ],
    leftovers: [],
  });
  assert.deepEqual(await descriptions(pool), [
    {
      object: 'column id of table runs',
      description: 'The number of the run.',
    },
    { object: 'table runs', description: 'One row for each run.' },
  ]);
});

test('a stale view and a stale function get their declared comments again when apply replaces them', async () => {
  await using db = await database();
  const pool = db.pool();
  await new PostgresDeclaration(
    [
      'CREATE VIEW public.answer AS SELECT 1 AS value',
      "COMMENT ON VIEW public.answer IS 'The answer.'",
      'CREATE FUNCTION public.twice(a int) RETURNS int LANGUAGE sql AS $$ SELECT a * 2 $$',
      "COMMENT ON FUNCTION public.twice IS 'Doubles a number.'",
    ],
    { name: 'test' },
  ).apply(new NodePostgresQueryable(pool, globalThis), { rows: 'replace' });
  const declaration = new PostgresDeclaration(
    [
      'CREATE VIEW public.answer AS SELECT 42 AS value',
      "COMMENT ON VIEW public.answer IS 'The answer.'",
      'CREATE FUNCTION public.twice(a int) RETURNS int LANGUAGE sql AS $$ SELECT a + a $$',
      "COMMENT ON FUNCTION public.twice IS 'Doubles a number.'",
    ],
    { name: 'test' },
  );

  await declaration.apply(new NodePostgresQueryable(pool, globalThis), {
    rows: 'keep',
  });

  assert.equal(
    (await declaration.drift(new NodePostgresQueryable(pool, globalThis)))
      .drift,
    'fits',
  );
  assert.deepEqual(await descriptions(pool), [
    {
      object: 'function twice(integer)',
      description: 'Doubles a number.',
    },
    { object: 'view answer', description: 'The answer.' },
  ]);
});

void test.each(
  [
    {
      refused: 'a comment on a table that the declaration does not declare',
      statements: [
        'CREATE TABLE app.runs (id int)',
        "COMMENT ON TABLE app.other IS 'x'",
      ],
    },
    {
      refused:
        'a comment on a column of a table that the declaration does not declare',
      statements: [
        'CREATE TABLE app.runs (id int)',
        "COMMENT ON COLUMN app.other.id IS 'x'",
      ],
    },
    {
      refused: 'a comment before the statement of its table',
      statements: [
        "COMMENT ON TABLE app.runs IS 'x'",
        'CREATE TABLE app.runs (id int)',
      ],
    },
    {
      refused: 'a comment on a view that names a declared table',
      statements: [
        'CREATE TABLE app.runs (id int)',
        "COMMENT ON VIEW app.runs IS 'x'",
      ],
    },
    {
      refused: 'a comment on an undeclared index',
      statements: [
        'CREATE TABLE app.runs (id int)',
        "COMMENT ON INDEX app.runs_pkey IS 'x'",
      ],
    },
    {
      refused: 'a comment on an undeclared function',
      statements: [
        'CREATE TABLE app.runs (id int)',
        "COMMENT ON FUNCTION app.count_runs() IS 'x'",
      ],
    },
    {
      refused: 'a comment on an undeclared schema',
      statements: [
        'CREATE TABLE app.runs (id int)',
        "COMMENT ON SCHEMA app IS 'x'",
      ],
    },
  ] as const,
  ({ refused, statements }) =>
    test(`the constructor refuses ${refused}, and names the comment`, () => {
      const comment = statements.find((statement) =>
        statement.startsWith('COMMENT'),
      );

      assert.throws(
        () => new PostgresDeclaration(statements, { name: 'test' }),
        {
          message: `A comment of a declaration describes an object that an earlier statement makes: ${String(comment)}`,
        },
      );
    }),
);

test('the constructor refuses two comments on one object', () => {
  assert.throws(
    () =>
      new PostgresDeclaration(
        [
          'CREATE TABLE app.runs (id int)',
          "COMMENT ON TABLE app.runs IS 'Runs.'",
          "COMMENT ON TABLE app.runs IS 'One row for each run.'",
        ],
        { name: 'test' },
      ),
    { message: 'A declaration names each object once: comment table app.runs' },
  );
});

test('a stale function that views read is replaced, and the views read the new function: an old database with no ledger', async () => {
  await using db = await database();
  const pool = db.pool();
  // An older elt made these with its own SQL; no operation of the package
  // makes a database with no ledger.
  await pool.query(`CREATE SCHEMA _warehouse;
    CREATE SCHEMA marts;
    CREATE FUNCTION _warehouse._elt_unversioned() RETURNS text LANGUAGE sql AS $$ SELECT 'old' $$;
    CREATE VIEW marts.versions AS SELECT _warehouse._elt_unversioned() AS version;
    CREATE VIEW marts.loud_versions AS SELECT upper(version) AS version FROM marts.versions`);
  const warehouse = new PostgresDeclaration(
    [
      'CREATE SCHEMA _warehouse',
      "CREATE FUNCTION _warehouse._elt_unversioned() RETURNS text LANGUAGE sql AS $$ SELECT 'new' $$",
    ],
    { name: 'test' },
  );

  await warehouse.apply(new NodePostgresQueryable(pool, globalThis), {
    rows: 'keep',
  });

  assert.equal(
    (await warehouse.drift(new NodePostgresQueryable(pool, globalThis))).drift,
    'fits',
  );
  assert.deepEqual(
    await rows(
      pool,
      'SELECT (SELECT version FROM marts.versions) AS versions, (SELECT version FROM marts.loud_versions) AS loud',
    ),
    [{ versions: 'new', loud: 'NEW' }],
  );
});

test('a declared view that reads a stale function is made from its statement, with its declared comment, and the declaration fits', async () => {
  await using db = await database();
  const pool = db.pool();
  const view = [
    'CREATE VIEW public.versions AS SELECT public.version() AS version',
    "COMMENT ON VIEW public.versions IS 'The version.'",
  ];
  await new PostgresDeclaration(
    [
      "CREATE FUNCTION public.version() RETURNS text LANGUAGE sql AS $$ SELECT 'old' $$",
      ...view,
    ],
    { name: 'test' },
  ).apply(new NodePostgresQueryable(pool, globalThis), { rows: 'replace' });
  const declaration = new PostgresDeclaration(
    [
      "CREATE FUNCTION public.version() RETURNS text LANGUAGE sql AS $$ SELECT 'new' $$",
      ...view,
    ],
    { name: 'test' },
  );

  await declaration.apply(new NodePostgresQueryable(pool, globalThis), {
    rows: 'keep',
  });

  assert.deepEqual(
    await declaration.drift(new NodePostgresQueryable(pool, globalThis)),
    {
      drift: 'fits',
      objects: [],
      leftovers: [],
    },
  );
  assert.deepEqual(await rows(pool, 'SELECT version FROM public.versions'), [
    { version: 'new' },
  ]);
  assert.deepEqual(await descriptions(pool), [
    { object: 'view versions', description: 'The version.' },
  ]);
});

test('drift and check need only the query of the session: a session with no transaction checks the tables that apply made', async () => {
  await using db = await database();
  const pool = db.pool();
  const table = new PostgresDeclaration(
    ['CREATE TABLE public.notes (id integer PRIMARY KEY)'],
    { name: 'test' },
  );
  await table.apply(new NodePostgresQueryable(pool, globalThis), {
    rows: 'keep',
  });
  const source = new NodePostgresQueryable(pool, globalThis);
  const reader: Pick<PostgresQueryable, 'query'> = {
    query: source.query.bind(source),
  };

  await table.check(reader);
  assert.equal((await table.drift(reader)).drift, 'fits');
});

// A table whose triggers write each event into app.audit: one for each row,
// one for each statement over its transition table, a constraint trigger,
// and one for each change of a column.
const audited = [
  'CREATE SCHEMA app',
  'CREATE TABLE app.runs (id int PRIMARY KEY, name text NOT NULL)',
  'CREATE TABLE app.audit (event text NOT NULL)',
  "CREATE FUNCTION app.audit_row() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN INSERT INTO app.audit VALUES (TG_ARGV[0] || ' ' || NEW.name); RETURN NEW; END $$",
  "CREATE FUNCTION app.audit_rows() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN INSERT INTO app.audit SELECT 'batch ' || count(*) FROM new_rows; RETURN NULL; END $$",
  "CREATE TRIGGER runs_audited AFTER INSERT ON app.runs FOR EACH ROW EXECUTE FUNCTION app.audit_row('row')",
  `CREATE TRIGGER runs_batched
AFTER INSERT ON "app"."runs"
REFERENCING NEW TABLE AS new_rows
FOR EACH STATEMENT
EXECUTE FUNCTION "app".audit_rows()`,
  "CREATE CONSTRAINT TRIGGER runs_checked AFTER INSERT ON app.runs DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION app.audit_row('deferred')",
  "CREATE OR REPLACE TRIGGER runs_renamed AFTER UPDATE OF name ON app.runs FOR EACH ROW WHEN (OLD.name IS DISTINCT FROM NEW.name) EXECUTE FUNCTION app.audit_row('renamed')",
] as const;

async function audit(pool: Pool): Promise<unknown[]> {
  return rows(pool, 'SELECT event FROM app.audit ORDER BY event');
}

test('a new database has none of the declared triggers, and apply makes each one with its ledger row, so check passes and each trigger fires', async () => {
  await using db = await database();
  const pool = db.pool();
  const declaration = new PostgresDeclaration(audited, {
    name: 'test',
    ledgerSchema: 'app',
  });

  const before = await declaration.drift(
    new NodePostgresQueryable(pool, globalThis),
  );
  await declaration.apply(new NodePostgresQueryable(pool, globalThis), {
    rows: 'replace',
  });
  await declaration.check(new NodePostgresQueryable(pool, globalThis));
  await pool.query("INSERT INTO app.runs VALUES (1, 'a'), (2, 'b')");
  await pool.query("UPDATE app.runs SET name = 'c' WHERE id = 2");

  assert.deepEqual(before.objects.slice(5), [
    { name: 'app.runs.runs_audited', kind: 'trigger', drift: 'missing' },
    { name: 'app.runs.runs_batched', kind: 'trigger', drift: 'missing' },
    { name: 'app.runs.runs_checked', kind: 'trigger', drift: 'missing' },
    { name: 'app.runs.runs_renamed', kind: 'trigger', drift: 'missing' },
  ]);
  assert.deepEqual(
    await rows(
      pool,
      "SELECT name, length(checksum) AS checksum FROM app.zukhruf_schema_drift WHERE kind = 'trigger' ORDER BY name",
    ),
    [
      { name: 'app.runs.runs_audited', checksum: 64 },
      { name: 'app.runs.runs_batched', checksum: 64 },
      { name: 'app.runs.runs_checked', checksum: 64 },
      { name: 'app.runs.runs_renamed', checksum: 64 },
    ],
  );
  assert.deepEqual(await audit(pool), [
    { event: 'batch 2' },
    { event: 'deferred a' },
    { event: 'deferred b' },
    { event: 'renamed c' },
    { event: 'row a' },
    { event: 'row b' },
  ]);
});

test('two declared triggers of one name on two tables are two objects: apply makes both, and each fits', async () => {
  await using db = await database();
  const pool = db.pool();
  const declaration = new PostgresDeclaration(
    [
      ...audited.slice(0, 4),
      'CREATE TABLE app.notes (id int PRIMARY KEY, name text NOT NULL)',
      "CREATE TRIGGER audited AFTER INSERT ON app.runs FOR EACH ROW EXECUTE FUNCTION app.audit_row('run')",
      "CREATE TRIGGER audited AFTER INSERT ON app.notes FOR EACH ROW EXECUTE FUNCTION app.audit_row('note')",
    ],
    { name: 'test' },
  );

  await declaration.apply(new NodePostgresQueryable(pool, globalThis), {
    rows: 'replace',
  });
  await pool.query(
    "INSERT INTO app.runs VALUES (1, 'a'); INSERT INTO app.notes VALUES (1, 'b')",
  );

  assert.deepEqual(
    await declaration.drift(new NodePostgresQueryable(pool, globalThis)),
    {
      drift: 'fits',
      objects: [],
      leftovers: [],
    },
  );
  assert.deepEqual(await audit(pool), [
    { event: 'note b' },
    { event: 'run a' },
  ]);
});

test('a declared trigger whose name only another table holds is missing', async () => {
  await using db = await database();
  const pool = db.pool();
  const declaration = new PostgresDeclaration(
    [
      ...audited.slice(0, 4),
      'CREATE TABLE app.notes (id int PRIMARY KEY, name text NOT NULL)',
      "CREATE TRIGGER audited AFTER INSERT ON app.notes FOR EACH ROW EXECUTE FUNCTION app.audit_row('note')",
    ],
    { name: 'test' },
  );
  await declaration.apply(new NodePostgresQueryable(pool, globalThis), {
    rows: 'replace',
  });
  await pool.query(`DROP TRIGGER audited ON app.notes;
    CREATE TRIGGER audited AFTER INSERT ON app.runs FOR EACH ROW EXECUTE FUNCTION app.audit_row('run')`);

  assert.deepEqual(
    await declaration.drift(new NodePostgresQueryable(pool, globalThis)),
    {
      drift: 'stale',
      objects: [
        { name: 'app.notes.audited', kind: 'trigger', drift: 'missing' },
      ],
      leftovers: [],
    },
  );
});

void test.each(
  [
    {
      refused: 'a trigger before the table it is on',
      statements: [
        'CREATE SCHEMA app',
        'CREATE FUNCTION app.f() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$',
        'CREATE TRIGGER t AFTER INSERT ON app.runs FOR EACH ROW EXECUTE FUNCTION app.f()',
        'CREATE TABLE app.runs (id int)',
      ],
      message:
        'A trigger of a declaration is on a table or a view that an earlier statement makes: CREATE TRIGGER t AFTER INSERT ON app.runs FOR EACH ROW EXECUTE FUNCTION app.f()',
    },
    {
      refused: 'a trigger on a table that the declaration does not make',
      statements: [
        'CREATE FUNCTION app.f() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$',
        'CREATE TRIGGER t AFTER INSERT ON app.runs FOR EACH ROW EXECUTE FUNCTION app.f()',
      ],
      message:
        'A trigger of a declaration is on a table or a view that an earlier statement makes: CREATE TRIGGER t AFTER INSERT ON app.runs FOR EACH ROW EXECUTE FUNCTION app.f()',
    },
    {
      refused: 'a trigger before the declared function it executes',
      statements: [
        'CREATE TABLE app.runs (id int)',
        'CREATE TRIGGER t AFTER INSERT ON app.runs FOR EACH ROW EXECUTE FUNCTION "app"."f"()',
        'CREATE FUNCTION app.f() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$',
      ],
      message:
        'A trigger of a declaration executes a declared function that an earlier statement makes: CREATE TRIGGER t AFTER INSERT ON app.runs FOR EACH ROW EXECUTE FUNCTION "app"."f"()',
    },
  ] as const,
  ({ refused, statements, message }) =>
    test(`the constructor refuses ${refused}`, () => {
      assert.throws(
        () => new PostgresDeclaration(statements, { name: 'test' }),
        { message },
      );
    }),
);

test('a changed trigger statement makes only the trigger stale, and apply replaces it, so the new trigger fires', async () => {
  await using db = await database();
  const pool = db.pool();
  await new PostgresDeclaration(audited, { name: 'test' }).apply(
    new NodePostgresQueryable(pool, globalThis),
    {
      rows: 'replace',
    },
  );
  const changed = new PostgresDeclaration(
    audited.map((statement) => statement.replace("('row')", "('each')")),
    { name: 'test' },
  );

  const report = await changed.drift(
    new NodePostgresQueryable(pool, globalThis),
  );
  await changed.apply(new NodePostgresQueryable(pool, globalThis), {
    rows: 'keep',
  });
  await pool.query("INSERT INTO app.runs VALUES (1, 'a')");

  assert.deepEqual(report, {
    drift: 'stale',
    objects: [
      { name: 'app.runs.runs_audited', kind: 'trigger', drift: 'stale' },
    ],
    leftovers: [],
  });
  assert.equal(
    (await changed.drift(new NodePostgresQueryable(pool, globalThis))).drift,
    'fits',
  );
  assert.deepEqual(await audit(pool), [
    { event: 'batch 1' },
    { event: 'deferred a' },
    { event: 'each a' },
  ]);
});

test('a declared trigger that a person drops by hand is missing, one that a person disables is stale, and apply makes each fire again', async () => {
  await using db = await database();
  const pool = db.pool();
  const declaration = new PostgresDeclaration(audited, { name: 'test' });
  await declaration.apply(new NodePostgresQueryable(pool, globalThis), {
    rows: 'replace',
  });
  await pool.query(`DROP TRIGGER runs_batched ON app.runs;
    ALTER TABLE app.runs DISABLE TRIGGER runs_audited`);

  const report = await declaration.drift(
    new NodePostgresQueryable(pool, globalThis),
  );
  await declaration.apply(new NodePostgresQueryable(pool, globalThis), {
    rows: 'keep',
  });
  await pool.query("INSERT INTO app.runs VALUES (1, 'a')");

  assert.deepEqual(report, {
    drift: 'stale',
    objects: [
      { name: 'app.runs.runs_audited', kind: 'trigger', drift: 'stale' },
      { name: 'app.runs.runs_batched', kind: 'trigger', drift: 'missing' },
    ],
    leftovers: [],
  });
  assert.equal(
    (await declaration.drift(new NodePostgresQueryable(pool, globalThis)))
      .drift,
    'fits',
  );
  assert.deepEqual(await audit(pool), [
    { event: 'batch 1' },
    { event: 'deferred a' },
    { event: 'row a' },
  ]);
});

void test.each(['keep', 'replace'] as const, (rowsOption) =>
  test(`a stale table that apply with rows ${rowsOption} makes again gets its declared triggers again, which do not fire for the rows that apply copies`, async () => {
    await using db = await database();
    const pool = db.pool();
    await new PostgresDeclaration(audited, { name: 'test' }).apply(
      new NodePostgresQueryable(pool, globalThis),
      {
        rows: 'replace',
      },
    );
    // The deferred trigger fires when the INSERT commits, before the DELETE.
    await pool.query("INSERT INTO app.runs VALUES (1, 'a')");
    await pool.query('DELETE FROM app.audit');
    const declaration = new PostgresDeclaration(
      audited.map((statement) =>
        statement.replace(
          'name text NOT NULL)',
          'name text NOT NULL, status text)',
        ),
      ),
      { name: 'test' },
    );

    await declaration.apply(new NodePostgresQueryable(pool, globalThis), {
      rows: rowsOption,
    });
    const copied = await audit(pool);
    await pool.query("INSERT INTO app.runs VALUES (2, 'b')");

    assert.deepEqual(copied, []);
    assert.deepEqual(await rows(pool, 'SELECT id FROM app.runs ORDER BY id'), [
      ...(rowsOption === 'keep' ? [{ id: 1 }] : []),
      { id: 2 },
    ]);
    assert.equal(
      (await declaration.drift(new NodePostgresQueryable(pool, globalThis)))
        .drift,
      'fits',
    );
    assert.deepEqual(await audit(pool), [
      { event: 'batch 1' },
      { event: 'deferred b' },
      { event: 'row b' },
    ]);
  }),
);

test('a stale function that a declared trigger and an undeclared trigger execute is replaced, and both triggers execute the new function', async () => {
  await using db = await database();
  const pool = db.pool();
  await new PostgresDeclaration(audited, { name: 'test' }).apply(
    new NodePostgresQueryable(pool, globalThis),
    {
      rows: 'replace',
    },
  );
  await pool.query(`CREATE TABLE app.notes (id int PRIMARY KEY, name text NOT NULL);
    CREATE TRIGGER notes_audited AFTER INSERT ON app.notes FOR EACH ROW EXECUTE FUNCTION app.audit_row('note')`);
  const declaration = new PostgresDeclaration(
    audited.map((statement) =>
      statement.replace("TG_ARGV[0] || ' '", "'new ' || TG_ARGV[0] || ' '"),
    ),
    { name: 'test' },
  );

  await declaration.apply(new NodePostgresQueryable(pool, globalThis), {
    rows: 'keep',
  });
  await pool.query(
    "INSERT INTO app.runs VALUES (1, 'a'); INSERT INTO app.notes VALUES (1, 'b')",
  );

  assert.equal(
    (await declaration.drift(new NodePostgresQueryable(pool, globalThis)))
      .drift,
    'fits',
  );
  assert.deepEqual(await audit(pool), [
    { event: 'batch 1' },
    { event: 'new deferred a' },
    { event: 'new note b' },
    { event: 'new row a' },
  ]);
});

test('apply makes a trigger that a stale table drops at its own place in the declaration, after a function that it executes and that is missing', async () => {
  await using db = await database();
  const pool = db.pool();
  await new PostgresDeclaration(audited.slice(0, 6), { name: 'test' }).apply(
    new NodePostgresQueryable(pool, globalThis),
    {
      rows: 'replace',
    },
  );
  const declaration = new PostgresDeclaration(
    [
      'CREATE SCHEMA app',
      'CREATE TABLE app.runs (id int PRIMARY KEY, name text NOT NULL, status text)',
      'CREATE TABLE app.audit (event text NOT NULL)',
      "CREATE FUNCTION app.audit_named() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN INSERT INTO app.audit VALUES ('named ' || NEW.name); RETURN NEW; END $$",
      'CREATE TRIGGER runs_audited AFTER INSERT ON app.runs FOR EACH ROW EXECUTE FUNCTION app.audit_named()',
    ],
    { name: 'test' },
  );

  await declaration.apply(new NodePostgresQueryable(pool, globalThis), {
    rows: 'keep',
  });
  await pool.query("INSERT INTO app.runs VALUES (1, 'a')");

  assert.equal(
    (await declaration.drift(new NodePostgresQueryable(pool, globalThis)))
      .drift,
    'fits',
  );
  assert.deepEqual(await audit(pool), [{ event: 'named a' }]);
});

test('a declared INSTEAD OF trigger on a stale view is made again after apply replaces the view', async () => {
  await using db = await database();
  const pool = db.pool();
  const view = (columns: string) => [
    'CREATE SCHEMA app',
    'CREATE TABLE app.runs (id int PRIMARY KEY, name text NOT NULL)',
    'CREATE FUNCTION app.insert_run() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN INSERT INTO app.runs VALUES (NEW.id, NEW.name); RETURN NEW; END $$',
    `CREATE VIEW app.run_names AS SELECT DISTINCT ${columns} FROM app.runs`,
    'CREATE TRIGGER run_names_insert INSTEAD OF INSERT ON app.run_names FOR EACH ROW EXECUTE FUNCTION app.insert_run()',
  ];
  await new PostgresDeclaration(view('id, name'), { name: 'test' }).apply(
    new NodePostgresQueryable(pool, globalThis),
    {
      rows: 'replace',
    },
  );
  const declaration = new PostgresDeclaration(
    view('id, name, upper(name) AS loud'),
    { name: 'test' },
  );

  await declaration.apply(new NodePostgresQueryable(pool, globalThis), {
    rows: 'keep',
  });
  await pool.query("INSERT INTO app.run_names (id, name) VALUES (1, 'a')");

  assert.equal(
    (await declaration.drift(new NodePostgresQueryable(pool, globalThis)))
      .drift,
    'fits',
  );
  assert.deepEqual(await rows(pool, 'SELECT loud FROM app.run_names'), [
    { loud: 'A' },
  ]);
});

// The ledger of the schema public: each row's kind, name and owner.
async function ledger(pool: Pool): Promise<unknown[]> {
  return rows(
    pool,
    'SELECT kind, name, owner FROM public.zukhruf_schema_drift ORDER BY kind, name',
  );
}

void test.each(
  [
    { given: 'no options', options: undefined },
    { given: 'no name', options: { ledgerSchema: 'public' } },
    { given: 'an empty name', options: { name: '' } },
  ],
  ({ given, options }) =>
    test(`the constructor throws TypeError for a declaration with ${given}`, () => {
      const statements = ['CREATE TABLE public.runs (id int PRIMARY KEY)'];

      assert.throws(
        () => {
          // @ts-expect-error -- a JavaScript caller can leave name out.
          return new PostgresDeclaration(statements, options);
        },
        {
          name: 'TypeError',
          message: `A declaration needs a name: '<npm package>/<declaration>'. It got ${String(options?.name)}.`,
        },
      );
    }),
);

test('apply and check take a name of 1,000 characters, and apply refuses a name that differs in its last letter', async () => {
  await using db = await database();
  const pool = db.pool();
  const statements = ['CREATE TABLE public.runs (id int PRIMARY KEY)'];
  const name = 'a'.repeat(1000);
  const declaration = new PostgresDeclaration(statements, { name });
  const other = new PostgresDeclaration(statements, {
    name: `${'a'.repeat(999)}b`,
  });

  await declaration.apply(new NodePostgresQueryable(pool, globalThis), {
    rows: 'keep',
  });

  await declaration.check(new NodePostgresQueryable(pool, globalThis));
  await assert.rejects(
    other.apply(new NodePostgresQueryable(pool, globalThis), { rows: 'keep' }),
    {
      name: 'Error',
      message: `An object of the declaration belongs to another declaration: public.runs (table) belongs to '${name}'.`,
    },
  );
  assert.deepEqual(await ledger(pool), [
    { kind: 'table', name: 'public.runs', owner: name },
  ]);
});

test('an apply adds the owner to a ledger that an older version wrote and claims its rows, though nothing drifted', async () => {
  await using db = await database();
  const pool = db.pool();
  const declaration = new PostgresDeclaration(
    [
      'CREATE TABLE public.runs (id int PRIMARY KEY)',
      'CREATE INDEX runs_by_id ON public.runs (id)',
    ],
    { name: '@zukhruf/runs/postgres' },
  );
  await declaration.apply(new NodePostgresQueryable(pool, globalThis), {
    rows: 'replace',
  });
  // The ledger as a version before the owner wrote it: no operation of this
  // version makes it.
  await pool.query('ALTER TABLE public.zukhruf_schema_drift DROP COLUMN owner');

  await declaration.apply(new NodePostgresQueryable(pool, globalThis), {
    rows: 'keep',
  });

  assert.deepEqual(await ledger(pool), [
    {
      kind: 'index',
      name: 'public.runs_by_id',
      owner: '@zukhruf/runs/postgres',
    },
    { kind: 'table', name: 'public.runs', owner: '@zukhruf/runs/postgres' },
  ]);
  assert.equal(
    (await declaration.drift(new NodePostgresQueryable(pool, globalThis)))
      .drift,
    'fits',
  );
});

test('an apply drops an index that an older version made and its ledger row, which has no owner, when the declaration no longer names it', async () => {
  await using db = await database();
  const pool = db.pool();
  await new PostgresDeclaration(
    [
      'CREATE TABLE public.runs (id int PRIMARY KEY, name text)',
      'CREATE INDEX runs_by_name ON public.runs (name)',
    ],
    { name: 'runs' },
  ).apply(new NodePostgresQueryable(pool, globalThis), { rows: 'replace' });
  // The ledger as a version before the owner wrote it.
  await pool.query('ALTER TABLE public.zukhruf_schema_drift DROP COLUMN owner');
  const declaration = new PostgresDeclaration(
    ['CREATE TABLE public.runs (id int PRIMARY KEY, name text)'],
    { name: 'runs' },
  );

  await declaration.apply(new NodePostgresQueryable(pool, globalThis), {
    rows: 'keep',
  });

  assert.deepEqual(await relations(pool, 'public'), [
    { name: 'runs', kind: 'r' },
    { name: 'runs_pkey', kind: 'i' },
    { name: 'zukhruf_schema_drift', kind: 'r' },
    { name: 'zukhruf_schema_drift_pkey', kind: 'i' },
  ]);
  assert.deepEqual(await ledger(pool), [
    { kind: 'table', name: 'public.runs', owner: 'runs' },
  ]);
});

test('apply refuses a declaration that names an object of another declaration, and changes nothing', async () => {
  await using db = await database();
  const pool = db.pool();
  await new PostgresDeclaration(
    ['CREATE TABLE public.runs (id int PRIMARY KEY)'],
    { name: '@zukhruf/runs/postgres' },
  ).apply(new NodePostgresQueryable(pool, globalThis), { rows: 'replace' });
  const other = new PostgresDeclaration(
    [
      'CREATE TABLE public.notes (id int PRIMARY KEY)',
      'CREATE TABLE public.runs (id int PRIMARY KEY)',
    ],
    { name: '@zukhruf/notes/postgres' },
  );

  await assert.rejects(
    other.apply(new NodePostgresQueryable(pool, globalThis), {
      rows: 'replace',
    }),
    {
      name: 'Error',
      message:
        "An object of the declaration belongs to another declaration: public.runs (table) belongs to '@zukhruf/runs/postgres'.",
    },
  );
  assert.deepEqual(
    await rows(pool, "SELECT to_regclass('public.notes') AS notes"),
    [{ notes: null }],
  );
  assert.deepEqual(await ledger(pool), [
    { kind: 'table', name: 'public.runs', owner: '@zukhruf/runs/postgres' },
  ]);
});

test('apply takes a schema that another declaration made, as several Helm releases install into one namespace, and each declaration fits', async () => {
  await using db = await database();
  const pool = db.pool();
  const runs = new PostgresDeclaration(
    ['CREATE SCHEMA app', 'CREATE TABLE app.runs (id int PRIMARY KEY)'],
    { name: '@zukhruf/runs/postgres' },
  );
  const notes = new PostgresDeclaration(
    ['CREATE SCHEMA app', 'CREATE TABLE app.notes (id int PRIMARY KEY)'],
    { name: '@zukhruf/notes/postgres' },
  );
  await runs.apply(new NodePostgresQueryable(pool, globalThis), {
    rows: 'replace',
  });

  await notes.apply(new NodePostgresQueryable(pool, globalThis), {
    rows: 'replace',
  });

  await runs.check(new NodePostgresQueryable(pool, globalThis));
  await notes.check(new NodePostgresQueryable(pool, globalThis));
  assert.deepEqual(await ledger(pool), [
    { kind: 'schema', name: 'app', owner: '@zukhruf/runs/postgres' },
    { kind: 'table', name: 'app.notes', owner: '@zukhruf/notes/postgres' },
    { kind: 'table', name: 'app.runs', owner: '@zukhruf/runs/postgres' },
  ]);
});

test('apply with rows keep drops each object that the declaration no longer names: a view, a function, a sequence, an index, a trigger, a comment and an empty table, and keeps the rows of the tables it names', async () => {
  await using db = await database();
  const pool = db.pool();
  const runs = 'CREATE TABLE public.runs (id int PRIMARY KEY, name text)';
  await new PostgresDeclaration(
    [
      runs,
      "COMMENT ON TABLE public.runs IS 'One row for each run.'",
      'CREATE INDEX runs_by_name ON public.runs (name)',
      'CREATE TABLE public.archive (id int PRIMARY KEY)',
      'CREATE VIEW public.run_names AS SELECT name FROM public.runs',
      'CREATE SEQUENCE public.numbers',
      "CREATE FUNCTION public.refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE 'refused'; END $$",
      'CREATE TRIGGER runs_refused BEFORE DELETE ON public.runs FOR EACH ROW EXECUTE FUNCTION public.refuse()',
    ],
    { name: 'runs' },
  ).apply(new NodePostgresQueryable(pool, globalThis), { rows: 'replace' });
  await pool.query("INSERT INTO public.runs VALUES (1, 'a')");
  const declaration = new PostgresDeclaration([runs], { name: 'runs' });

  await declaration.apply(new NodePostgresQueryable(pool, globalThis), {
    rows: 'keep',
  });

  assert.deepEqual(await relations(pool, 'public'), [
    { name: 'runs', kind: 'r' },
    { name: 'runs_pkey', kind: 'i' },
    { name: 'zukhruf_schema_drift', kind: 'r' },
    { name: 'zukhruf_schema_drift_pkey', kind: 'i' },
  ]);
  assert.deepEqual(
    await rows(
      pool,
      "SELECT proname AS name FROM pg_proc WHERE pronamespace = 'public'::regnamespace",
    ),
    [],
  );
  assert.deepEqual(
    await rows(
      pool,
      "SELECT tgname AS name FROM pg_trigger WHERE tgrelid = 'public.runs'::regclass",
    ),
    [],
  );
  assert.deepEqual(
    await rows(
      pool,
      "SELECT obj_description('public.runs'::regclass) AS comment",
    ),
    [{ comment: null }],
  );
  assert.deepEqual(await rows(pool, 'SELECT id, name FROM public.runs'), [
    { id: 1, name: 'a' },
  ]);
  assert.deepEqual(await ledger(pool), [
    { kind: 'table', name: 'public.runs', owner: 'runs' },
  ]);
  assert.equal(
    (await declaration.drift(new NodePostgresQueryable(pool, globalThis)))
      .drift,
    'fits',
  );
});

test('apply with rows keep refuses a removed table that has rows with SchemaDriftError naming the table and its rows, and changes nothing', async () => {
  await using db = await database();
  const pool = db.pool();
  await new PostgresDeclaration(
    [
      'CREATE TABLE public.runs (id int PRIMARY KEY)',
      'CREATE TABLE public.archive (id int PRIMARY KEY)',
      'CREATE VIEW public.archived AS SELECT id FROM public.archive',
    ],
    { name: 'runs' },
  ).apply(new NodePostgresQueryable(pool, globalThis), { rows: 'replace' });
  await pool.query('INSERT INTO public.archive VALUES (1), (2)');
  const declaration = new PostgresDeclaration(
    ['CREATE TABLE public.runs (id int PRIMARY KEY)'],
    { name: 'runs' },
  );
  const before = await ledger(pool);

  const error = await declaration
    .apply(new NodePostgresQueryable(pool, globalThis), { rows: 'keep' })
    .then(
      () => undefined,
      (rejected: unknown) => rejected,
    );

  assert.ok(error instanceof SchemaDriftError);
  assert.deepEqual(error.objects, [
    { name: 'public.archive', kind: 'table', drift: 'removed', rows: 2 },
  ]);
  assert.equal(
    error.message,
    [
      'The database does not store the declaration as declared:',
      '  public.archive (table) is removed and has 2 rows.',
      "Move the rows, or apply with rows: 'replace'.",
    ].join('\n'),
  );
  assert.deepEqual(
    await rows(pool, 'SELECT id FROM public.archived ORDER BY id'),
    [{ id: 1 }, { id: 2 }],
  );
  assert.deepEqual(await ledger(pool), before);
});

test('apply with rows replace drops a removed table that has rows', async () => {
  await using db = await database();
  const pool = db.pool();
  await new PostgresDeclaration(
    [
      'CREATE TABLE public.runs (id int PRIMARY KEY)',
      'CREATE TABLE public.archive (id int PRIMARY KEY, run int REFERENCES public.runs (id))',
    ],
    { name: 'runs' },
  ).apply(new NodePostgresQueryable(pool, globalThis), { rows: 'replace' });
  await pool.query(
    'INSERT INTO public.runs VALUES (1); INSERT INTO public.archive VALUES (1, 1)',
  );
  const declaration = new PostgresDeclaration(
    ['CREATE TABLE public.runs (id int PRIMARY KEY)'],
    { name: 'runs' },
  );

  await declaration.apply(new NodePostgresQueryable(pool, globalThis), {
    rows: 'replace',
  });

  assert.deepEqual(
    await rows(pool, "SELECT to_regclass('public.archive') AS archive"),
    [{ archive: null }],
  );
  assert.deepEqual(await rows(pool, 'SELECT id FROM public.runs'), [{ id: 1 }]);
  assert.deepEqual(await ledger(pool), [
    { kind: 'table', name: 'public.runs', owner: 'runs' },
  ]);
});

test('apply never drops a schema that the declaration no longer names: it forgets its ledger row', async () => {
  await using db = await database();
  const pool = db.pool();
  await new PostgresDeclaration(
    ['CREATE SCHEMA app', 'CREATE TABLE app.runs (id int PRIMARY KEY)'],
    { name: 'runs' },
  ).apply(new NodePostgresQueryable(pool, globalThis), { rows: 'replace' });
  const declaration = new PostgresDeclaration(
    ['CREATE TABLE public.runs (id int PRIMARY KEY)'],
    { name: 'runs' },
  );

  await declaration.apply(new NodePostgresQueryable(pool, globalThis), {
    rows: 'keep',
  });

  assert.deepEqual(await relations(pool, 'app'), []);
  assert.deepEqual(
    await rows(
      pool,
      "SELECT nspname AS name FROM pg_namespace WHERE nspname = 'app'",
    ),
    [{ name: 'app' }],
  );
  assert.deepEqual(await ledger(pool), [
    { kind: 'table', name: 'public.runs', owner: 'runs' },
  ]);
});

test('apply drops a removed table after the declared view that read it, and makes the view from its new statement', async () => {
  await using db = await database();
  const pool = db.pool();
  await new PostgresDeclaration(
    [
      'CREATE TABLE public.old_runs (id int PRIMARY KEY)',
      'CREATE VIEW public.run_ids AS SELECT id FROM public.old_runs',
      "COMMENT ON VIEW public.run_ids IS 'The ids.'",
    ],
    { name: 'runs' },
  ).apply(new NodePostgresQueryable(pool, globalThis), { rows: 'replace' });
  const declaration = new PostgresDeclaration(
    [
      'CREATE TABLE public.runs (id int PRIMARY KEY)',
      'CREATE VIEW public.run_ids AS SELECT id FROM public.runs',
      "COMMENT ON VIEW public.run_ids IS 'The ids.'",
    ],
    { name: 'runs' },
  );

  await declaration.apply(new NodePostgresQueryable(pool, globalThis), {
    rows: 'keep',
  });
  await pool.query('INSERT INTO public.runs VALUES (7)');

  assert.deepEqual(await rows(pool, 'SELECT id FROM public.run_ids'), [
    { id: 7 },
  ]);
  assert.deepEqual(
    await rows(pool, "SELECT to_regclass('public.old_runs') AS old"),
    [{ old: null }],
  );
  assert.equal(
    (await declaration.drift(new NodePostgresQueryable(pool, globalThis)))
      .drift,
    'fits',
  );
});

test('a view that no declaration names on a removed table makes apply fail with the error of the database, and the database stays as it was', async () => {
  await using db = await database();
  const pool = db.pool();
  await new PostgresDeclaration(
    [
      'CREATE TABLE public.runs (id int PRIMARY KEY)',
      'CREATE TABLE public.archive (id int PRIMARY KEY)',
    ],
    { name: 'runs' },
  ).apply(new NodePostgresQueryable(pool, globalThis), { rows: 'replace' });
  await pool.query(
    'CREATE VIEW public.archived AS SELECT id FROM public.archive',
  );
  const declaration = new PostgresDeclaration(
    ['CREATE TABLE public.runs (id int PRIMARY KEY)'],
    { name: 'runs' },
  );
  const before = await ledger(pool);

  await assert.rejects(
    declaration.apply(new NodePostgresQueryable(pool, globalThis), {
      rows: 'keep',
    }),
    {
      sqlState: '2BP01',
    },
  );
  assert.deepEqual(
    await rows(pool, "SELECT to_regclass('public.archive')::text AS archive"),
    [{ archive: 'archive' }],
  );
  assert.deepEqual(await ledger(pool), before);
});

test("a declaration that composes another package's statements owns them under its own name: the other declaration's apply refuses them, and the composite drops them when it stops naming them", async () => {
  await using db = await database();
  const pool = db.pool();
  const store = new PostgresDeclaration(
    ['CREATE TABLE public.checkpoints (id text PRIMARY KEY)'],
    { name: '@zukhruf/checkpoint/postgres' },
  );
  const warehouse = new PostgresDeclaration(
    ['CREATE TABLE public.runs (id int PRIMARY KEY)', ...store.statements],
    { name: '@elt/warehouse/postgres' },
  );

  await warehouse.apply(new NodePostgresQueryable(pool, globalThis), {
    rows: 'replace',
  });

  assert.deepEqual(await ledger(pool), [
    {
      kind: 'table',
      name: 'public.checkpoints',
      owner: '@elt/warehouse/postgres',
    },
    { kind: 'table', name: 'public.runs', owner: '@elt/warehouse/postgres' },
  ]);
  await store.check(new NodePostgresQueryable(pool, globalThis));
  await assert.rejects(
    store.apply(new NodePostgresQueryable(pool, globalThis), {
      rows: 'replace',
    }),
    {
      message:
        "An object of the declaration belongs to another declaration: public.checkpoints (table) belongs to '@elt/warehouse/postgres'.",
    },
  );

  await new PostgresDeclaration(
    ['CREATE TABLE public.runs (id int PRIMARY KEY)'],
    { name: '@elt/warehouse/postgres' },
  ).apply(new NodePostgresQueryable(pool, globalThis), { rows: 'keep' });

  assert.deepEqual(
    await rows(pool, "SELECT to_regclass('public.checkpoints') AS checkpoints"),
    [{ checkpoints: null }],
  );
});

test('apply keeps an index that another declaration owns on a declared table', async () => {
  await using db = await database();
  const pool = db.pool();
  const chats = new PostgresDeclaration(
    ['CREATE TABLE public.chats (id int PRIMARY KEY, "userId" text)'],
    { name: 'chats' },
  );
  const search = new PostgresDeclaration(
    ['CREATE INDEX chats_by_user ON public.chats ("userId")'],
    { name: 'search' },
  );
  await chats.apply(new NodePostgresQueryable(pool, globalThis), {
    rows: 'replace',
  });
  await search.apply(new NodePostgresQueryable(pool, globalThis), {
    rows: 'replace',
  });

  await chats.apply(new NodePostgresQueryable(pool, globalThis), {
    rows: 'keep',
  });

  await search.check(new NodePostgresQueryable(pool, globalThis));
  assert.deepEqual(await ledger(pool), [
    { kind: 'index', name: 'public.chats_by_user', owner: 'search' },
    { kind: 'table', name: 'public.chats', owner: 'chats' },
  ]);
});

// The session counts each query that it sends, in the transaction too.
function counting(inner: PostgresQueryable): {
  session: PostgresQueryable;
  queries: () => number;
} {
  let sent = 0;
  const wrap = (wrapped: PostgresQueryable): PostgresQueryable => ({
    query: (sql, parameters, options) => {
      sent += 1;
      return wrapped.query(sql, parameters, options);
    },
    transaction: (work, options) =>
      wrapped.transaction((t) => work(wrap(t)), options),
  });
  return { session: wrap(inner), queries: () => sent };
}

// A declaration of a schema with its tables, an index on each, a view, a
// function, a trigger and a comment; with stale, the first table has a
// column more.
function tables(schema: string, count: number, stale = false) {
  return new PostgresDeclaration(
    [
      `CREATE SCHEMA ${schema}`,
      ...Array.from({ length: count }, (_, index) => [
        `CREATE TABLE ${schema}.t${index} (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, name text NOT NULL${stale && index === 0 ? ', extra int' : ''})`,
        `CREATE INDEX t${index}_name ON ${schema}.t${index} (name)`,
      ]).flat(),
      `CREATE VIEW ${schema}.names AS SELECT name FROM ${schema}.t0`,
      `CREATE FUNCTION ${schema}.touch() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$`,
      `CREATE TRIGGER t0_touch BEFORE INSERT ON ${schema}.t0 FOR EACH ROW EXECUTE FUNCTION ${schema}.touch()`,
      `COMMENT ON TABLE ${schema}.t0 IS 'the first'`,
    ],
    { name: `test/${schema}` },
  );
}

// The queries of the call, through the counting session.
async function sent(
  pool: Pool,
  call: (session: PostgresQueryable) => Promise<unknown>,
): Promise<number> {
  const { session: wrapped, queries } = counting(
    new NodePostgresQueryable(pool, globalThis),
  );
  await call(wrapped);
  return queries();
}

test('drift sends two queries to a new database, check and drift one and apply five to a fitting one, for 2 declared tables as for 12', async () => {
  const counts = [];

  for (const [schema, count] of [
    ['few', 2],
    ['many', 12],
  ] as const) {
    await using db = await database();
    const pool = db.pool();
    const declaration = tables(schema, count);
    const fresh = await sent(pool, (s) => declaration.drift(s));
    await declaration.apply(new NodePostgresQueryable(pool, globalThis), {
      rows: 'replace',
    });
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
  const pool = db.pool();
  const counts = [];

  for (const [schema, count] of [
    ['few', 2],
    ['many', 12],
  ] as const) {
    await tables(schema, count).apply(
      new NodePostgresQueryable(pool, globalThis),
      {
        rows: 'replace',
      },
    );
    await pool.query(`INSERT INTO ${schema}.t0 (name) VALUES ('kept')`);
    counts.push({
      keep: await sent(pool, (s) =>
        tables(schema, count, true).apply(s, { rows: 'keep' }),
      ),
      replace: await sent(pool, (s) =>
        tables(schema, count).apply(s, { rows: 'replace' }),
      ),
    });
  }

  assert.deepEqual(counts[1], counts[0]);
  assert.deepEqual(await rows(pool, 'SELECT name FROM many.t0'), []);
});

test('apply drops a table that the declaration no longer names after it rebuilds a declared table that referred to it, and the rows of the declared table stay', async () => {
  await using db = await database();
  const pool = db.pool();
  await new PostgresDeclaration(
    [
      'CREATE TABLE public.kinds (id int PRIMARY KEY)',
      'CREATE TABLE public.runs (id int PRIMARY KEY, kind int REFERENCES public.kinds (id))',
    ],
    { name: 'runs' },
  ).apply(new NodePostgresQueryable(pool, globalThis), { rows: 'replace' });
  await pool.query('INSERT INTO public.runs (id) VALUES (1)');
  const declaration = new PostgresDeclaration(
    ['CREATE TABLE public.runs (id int PRIMARY KEY, kind int)'],
    { name: 'runs' },
  );

  await declaration.apply(new NodePostgresQueryable(pool, globalThis), {
    rows: 'keep',
  });

  assert.deepEqual(
    await rows(pool, "SELECT to_regclass('public.kinds') AS kinds"),
    [{ kinds: null }],
  );
  assert.deepEqual(await rows(pool, 'SELECT id FROM public.runs'), [{ id: 1 }]);
  assert.equal(
    (await declaration.drift(new NodePostgresQueryable(pool, globalThis)))
      .drift,
    'fits',
  );
});

test('drift lists an object that the name owns and no longer names as a leftover, its drift stays fits, and check passes', async () => {
  await using db = await database();
  const pool = db.pool();
  const runs = 'CREATE TABLE public.runs (id int PRIMARY KEY, name text)';
  await new PostgresDeclaration(
    [
      runs,
      'CREATE INDEX runs_by_name ON public.runs (name)',
      'CREATE TABLE public.archive (id int PRIMARY KEY)',
    ],
    { name: 'runs' },
  ).apply(new NodePostgresQueryable(pool, globalThis), { rows: 'replace' });
  const declaration = new PostgresDeclaration([runs], { name: 'runs' });

  assert.deepEqual(
    await declaration.drift(new NodePostgresQueryable(pool, globalThis)),
    {
      drift: 'fits',
      objects: [],
      leftovers: [
        { name: 'public.runs_by_name', kind: 'index' },
        { name: 'public.archive', kind: 'table' },
      ],
    },
  );
  await declaration.check(new NodePostgresQueryable(pool, globalThis));
});

test('drift of a ledger that a version before the owner wrote lists no leftover', async () => {
  await using db = await database();
  const pool = db.pool();
  const runs = 'CREATE TABLE public.runs (id int PRIMARY KEY)';
  await new PostgresDeclaration(
    [runs, 'CREATE TABLE public.archive (id int PRIMARY KEY)'],
    { name: 'runs' },
  ).apply(new NodePostgresQueryable(pool, globalThis), { rows: 'replace' });
  await pool.query('ALTER TABLE public.zukhruf_schema_drift DROP COLUMN owner');

  assert.deepEqual(
    await new PostgresDeclaration([runs], { name: 'runs' }).drift(
      new NodePostgresQueryable(pool, globalThis),
    ),
    { drift: 'fits', objects: [], leftovers: [] },
  );
});
