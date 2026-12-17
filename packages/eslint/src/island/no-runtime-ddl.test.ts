import { test } from 'node:test';

import { fixtureWorkspace } from '../testing/fixture-workspace.ts';
import { typedRuleTester } from '../testing/rule-tester.ts';
import plugin from './plugin.ts';

const rule = plugin.rules['no-runtime-ddl'];

// The declarations as the published packages declare them.
const schemaDrift = `export declare class SqliteDeclaration {
  constructor(statements: readonly string[]);
  check(database: unknown): void;
  apply(database: unknown, options: { readonly rows: 'keep' | 'replace' }): void;
}
export declare class PostgresDeclaration {
  constructor(statements: readonly string[]);
  apply(session: unknown, options: { readonly rows: 'keep' | 'replace' }): Promise<void>;
}`;
const sqliteDrift = `export declare class Declaration {
  constructor(statements: readonly string[]);
  apply(database: unknown, options: { readonly rows: 'keep' | 'replace' }): void;
}`;
const database = `type Declared = { readonly name: string; readonly statements: readonly string[] };
export declare class SqliteDatabase {
  readonly engine: 'sqlite';
  provision(declaration: Declared, options: { readonly rows: 'keep' | 'replace' }): void;
}
export declare class PostgresDatabase {
  readonly engine: 'postgres';
  provision(declaration: Declared, options: { readonly rows: 'keep' | 'replace' }): Promise<void>;
}
export type Database = SqliteDatabase | PostgresDatabase;`;

// On disk, so the tsconfig holds the cases: the project service gives at most
// eight files of a process its default project.
async function workspace() {
  return fixtureWorkspace({
    'nx.json': '{}',
    'tsconfig.json': JSON.stringify({
      compilerOptions: {
        strict: true,
        noEmit: true,
        target: 'esnext',
        module: 'nodenext',
        lib: ['esnext'],
        types: [],
      },
      include: ['packages/**/*.ts', 'apps/**/*.ts'],
    }),
    'packages/island/project.json': JSON.stringify({ tags: ['layer:island'] }),
    'packages/island/src/case.ts': 'export {};\n',
    'packages/database/package.json': JSON.stringify({
      name: '@zukhruf/database',
      nx: { tags: ['layer:island'] },
    }),
    'packages/database/src/case.ts': 'export {};\n',
    'apps/host/project.json': JSON.stringify({ tags: ['scope:app'] }),
    'apps/host/src/case.ts': 'export {};\n',
    'node_modules/@zukhruf/schema-drift/package.json': JSON.stringify({
      name: '@zukhruf/schema-drift',
      exports: {
        '.': './index.d.ts',
        './sqlite': './index.d.ts',
      },
    }),
    'node_modules/@zukhruf/schema-drift/index.d.ts': schemaDrift,
    'node_modules/@zukhruf/sqlite-drift/package.json': JSON.stringify({
      name: '@zukhruf/sqlite-drift',
      exports: { '.': './index.d.ts' },
    }),
    'node_modules/@zukhruf/sqlite-drift/index.d.ts': sqliteDrift,
    'node_modules/@zukhruf/database/package.json': JSON.stringify({
      name: '@zukhruf/database',
      exports: { '.': './index.d.ts', './sqlite': './index.d.ts' },
    }),
    'node_modules/@zukhruf/database/index.d.ts': database,
  });
}

const ddl = (verb: string, kind: string) => [
  { messageId: 'ddl', data: { verb, kind } },
];

test('a CREATE TABLE in library code is reported, and the same text in a host passes', async () => {
  await using fixture = await workspace();
  const code = `export const make = 'CREATE TABLE jobs (id INTEGER PRIMARY KEY)';`;

  typedRuleTester(fixture.root).run('no-runtime-ddl', rule, {
    valid: [{ code, filename: fixture.path('apps/host/src/case.ts') }],
    invalid: [
      {
        code,
        filename: fixture.path('packages/island/src/case.ts'),
        errors: ddl('CREATE', 'TABLE'),
      },
    ],
  });
});

test('every verb and kind is reported, with its modifiers; a query passes', async () => {
  await using fixture = await workspace();
  const filename = fixture.path('packages/island/src/case.ts');

  typedRuleTester(fixture.root).run('no-runtime-ddl', rule, {
    valid: [{ code: `export const q = 'SELECT id FROM jobs';`, filename }],
    invalid: [
      [`alter table jobs add column note TEXT`, 'ALTER', 'TABLE'],
      [`DROP INDEX IF EXISTS jobs_by_state`, 'DROP', 'INDEX'],
      [`CREATE OR REPLACE VIEW ready AS SELECT 1`, 'CREATE', 'VIEW'],
      [`CREATE OR ALTER VIEW dbo.ready AS SELECT 1`, 'CREATE', 'VIEW'],
      [
        `CREATE UNIQUE NONCLUSTERED INDEX by_key ON dbo.jobs (key)`,
        'CREATE',
        'INDEX',
      ],
      [`CREATE SEQUENCE IF NOT EXISTS tokens`, 'CREATE', 'SEQUENCE'],
    ].map(([sql, verb, kind]) => ({
      code: `export const s = \`${sql}\`;`,
      filename,
      errors: ddl(verb ?? '', kind ?? ''),
    })),
  });
});

test('a statement after a semicolon, on its own line or upper case inside T-SQL is read; prose is not', async () => {
  await using fixture = await workspace();
  const filename = fixture.path('packages/island/src/case.ts');

  typedRuleTester(fixture.root).run('no-runtime-ddl', rule, {
    valid: [
      {
        code: `export const m = 'The role cannot create table jobs in this schema';`,
        filename,
      },
    ],
    invalid: [
      {
        code: `export const s = 'PRAGMA foreign_keys = OFF; create table jobs (id INTEGER)';`,
        filename,
        errors: ddl('CREATE', 'TABLE'),
      },
      {
        code: `export const s = \`SELECT 1\n  create index by_state on jobs (state)\`;`,
        filename,
        errors: ddl('CREATE', 'INDEX'),
      },
      {
        code: `export const s = "IF OBJECT_ID('dbo.jobs') IS NULL CREATE TABLE dbo.jobs (id INT)";`,
        filename,
        errors: ddl('CREATE', 'TABLE'),
      },
    ],
  });
});

test('DDL inside a SQL comment passes', async () => {
  await using fixture = await workspace();
  const filename = fixture.path('packages/island/src/case.ts');

  typedRuleTester(fixture.root).run('no-runtime-ddl', rule, {
    valid: [
      {
        code: `export const s = \`-- CREATE TABLE jobs (id INTEGER)\nSELECT 1 /* DROP TABLE jobs */\`;`,
        filename,
      },
    ],
    invalid: [
      {
        code: `export const s = \`-- the queue\nDROP TABLE jobs\`;`,
        filename,
        errors: ddl('DROP', 'TABLE'),
      },
    ],
  });
});

test('an object whose whole name comes from data passes; a name with a literal part, a const of the file or a call on literals is reported', async () => {
  await using fixture = await workspace();
  const filename = fixture.path('packages/island/src/case.ts');

  typedRuleTester(fixture.root).run('no-runtime-ddl', rule, {
    valid: [
      {
        code: `export const make = (table: string) => \`CREATE TABLE \${table} (id INTEGER)\`;`,
        filename,
      },
      {
        code: `export const make = (schema: string, table: string) => \`CREATE TABLE "\${schema}"."\${table}" (id INTEGER)\`;`,
        filename,
      },
      {
        code: `export const index = (table: string) => \`CREATE INDEX by_id ON \${table} (id)\`;`,
        filename,
      },
      {
        code: `let name = 'jobs'; export const make = () => \`CREATE TABLE \${name} (id INTEGER)\`;`,
        filename,
      },
    ],
    invalid: [
      {
        code: `export const make = (schema: string) => \`CREATE TABLE \${schema}.jobs (id INTEGER)\`;`,
        filename,
        errors: ddl('CREATE', 'TABLE'),
      },
      {
        code: `const NAME = 'jobs'; export const make = () => \`CREATE TABLE \${NAME} (id INTEGER)\`;`,
        filename,
        errors: ddl('CREATE', 'TABLE'),
      },
      {
        code: `declare function inWarehouse(name: string): string; export const make = () => \`CREATE TABLE \${inWarehouse('_writers')} (id INTEGER)\`;`,
        filename,
        errors: ddl('CREATE', 'TABLE'),
      },
      {
        code: `export const index = (schema: string) => \`CREATE INDEX by_id ON \${schema}.jobs (id)\`;`,
        filename,
        errors: ddl('CREATE', 'INDEX'),
      },
    ],
  });
});

test('a temporary object passes: TEMP, TEMPORARY, a #table, the temp and pg_temp schemas, and an index that SQLite names in its temp schema', async () => {
  await using fixture = await workspace();
  const filename = fixture.path('packages/island/src/case.ts');

  typedRuleTester(fixture.root).run('no-runtime-ddl', rule, {
    valid: [
      `CREATE TEMP TABLE batch (id INTEGER)`,
      `CREATE TEMPORARY VIEW recent AS SELECT 1`,
      `CREATE TABLE #batch (id INT)`,
      `CREATE TABLE [#batch] (id INT)`,
      `CREATE TABLE temp.batch (id INTEGER)`,
      `DROP TABLE IF EXISTS pg_temp.batch`,
      `CREATE INDEX temp.by_state ON batch (state)`,
    ].map((sql) => ({ code: `export const s = '${sql}';`, filename })),
    invalid: [
      {
        code: `export const s = 'CREATE TABLE main.batch (id INTEGER)';`,
        filename,
        errors: ddl('CREATE', 'TABLE'),
      },
      {
        code: `export const s = 'CREATE INDEX main.by_state ON jobs (state)';`,
        filename,
        errors: ddl('CREATE', 'INDEX'),
      },
    ],
  });
});

test('statements that flow into a declaration pass: in place, through a const, through a spread, and into the Declaration of either package', async () => {
  await using fixture = await workspace();
  const filename = fixture.path('packages/island/src/case.ts');
  const table = `'CREATE TABLE jobs (id INTEGER)'`;

  typedRuleTester(fixture.root).run('no-runtime-ddl', rule, {
    valid: [
      `import { SqliteDeclaration } from '@zukhruf/schema-drift'; export const d = new SqliteDeclaration([${table}]);`,
      `import { PostgresDeclaration } from '@zukhruf/schema-drift'; const TABLE = ${table}; export const d = new PostgresDeclaration([TABLE]);`,
      `import { SqliteDeclaration } from '@zukhruf/schema-drift'; const BASE = [${table}]; export const d = new SqliteDeclaration([...BASE, 'CREATE INDEX by_id ON jobs (id)']);`,
      `import { Declaration } from '@zukhruf/sqlite-drift'; export const d = new Declaration([${table}]);`,
      `import { SqliteDeclaration as Schema } from '@zukhruf/schema-drift/sqlite'; export const d = new Schema([${table}]);`,
      // schema-drift's own classes, by their names.
      `class SqliteDeclaration { constructor(readonly statements: string[]) {} } export const d = new SqliteDeclaration([${table}]);`,
    ].map((code) => ({ code, filename })),
    invalid: [
      {
        code: `import { Declaration } from './declaration.ts'; export const d = new Declaration([${table}]);`,
        filename,
        errors: ddl('CREATE', 'TABLE'),
      },
      {
        code: `class Declaration { constructor(readonly statements: string[]) {} } export const d = new Declaration([${table}]);`,
        filename,
        errors: ddl('CREATE', 'TABLE'),
      },
      {
        code: `import { SqliteDeclaration } from '@zukhruf/schema-drift'; export const d = new SqliteDeclaration(['CREATE TABLE runs (id INTEGER)']); export const extra = ${table};`,
        filename,
        errors: ddl('CREATE', 'TABLE'),
      },
    ],
  });
});

test('a string inside a template is read once, with the template', async () => {
  await using fixture = await workspace();
  const filename = fixture.path('packages/island/src/case.ts');

  typedRuleTester(fixture.root).run('no-runtime-ddl', rule, {
    valid: [],
    invalid: [
      {
        code: `export const s = \`\${'CREATE TABLE jobs (id INTEGER)'}\`;`,
        filename,
        errors: ddl('CREATE', 'TABLE'),
      },
    ],
  });
});

test('the apply of a declaration of schema-drift or sqlite-drift is reported in library code; check, a host and other applies pass', async () => {
  await using fixture = await workspace();
  const island = fixture.path('packages/island/src/case.ts');
  const make = `import { SqliteDeclaration } from '@zukhruf/schema-drift'; declare const database: unknown; const d = new SqliteDeclaration([]);`;

  typedRuleTester(fixture.root).run('no-runtime-ddl', rule, {
    valid: [
      {
        code: `${make} d.apply(database, { rows: 'keep' });`,
        filename: fixture.path('apps/host/src/case.ts'),
      },
      { code: `${make} d.check(database);`, filename: island },
      {
        code: `declare function log(...values: unknown[]): void; log.apply(undefined, [1]);`,
        filename: island,
      },
      {
        code: `class SqliteDeclaration { apply(database: unknown): void {} } new SqliteDeclaration().apply(1);`,
        filename: island,
      },
    ],
    invalid: [
      {
        code: `${make} d.apply(database, { rows: 'keep' });`,
        filename: island,
        errors: [{ messageId: 'apply' }],
      },
      {
        code: `import { PostgresDeclaration } from '@zukhruf/schema-drift'; const make = (): PostgresDeclaration | undefined => undefined; export async function prepare(session: unknown) { await make()?.apply(session, { rows: 'keep' }); }`,
        filename: island,
        errors: [{ messageId: 'apply' }],
      },
      {
        code: `import { Declaration } from '@zukhruf/sqlite-drift'; declare const schema: Declaration; schema.apply(1, { rows: 'replace' });`,
        filename: island,
        errors: [{ messageId: 'apply' }],
      },
    ],
  });
});

test('the apply inside an install that the module exports is the host entry point and passes; an apply in any other function is reported', async () => {
  await using fixture = await workspace();
  const island = fixture.path('packages/island/src/case.ts');
  const make = `import { SqliteDeclaration } from '@zukhruf/schema-drift'; const d = new SqliteDeclaration([]); declare function transaction(database: unknown, run: () => void): void;`;
  const apply = `d.apply(database, { rows: 'keep' });`;

  typedRuleTester(fixture.root).run('no-runtime-ddl', rule, {
    valid: [
      // PostgresStore.install of @zukhruf/mutex.
      `${make} export class Store { static async install(database: unknown) { ${apply} } }`,
      // Contractor.install of @zukhruf/sqlite-queue, in a callback of its transaction.
      `${make} export class Contractor { static install(database: unknown): void { transaction(database, () => { ${apply} }); } }`,
      `${make} export function install(database: unknown) { ${apply} }`,
      `${make} class Tables { static install(database: unknown) { ${apply} } } export { Tables };`,
      // SqliteJobQueue.install hands over to the install of its tables.
      `${make} export class Tables { static install(database: unknown) { ${apply} } } export class Queue { static install(database: unknown) { Tables.install(database); } }`,
    ].map((code) => ({ code, filename: island })),
    invalid: [
      `${make} export class Store { static open(database: unknown) { ${apply} } }`,
      `${make} export class Store { install(database: unknown) { ${apply} } }`,
      `${make} export class Store { private static install(database: unknown) { ${apply} } }`,
      `${make} export class Store { static #install(database: unknown) { ${apply} } }`,
      `${make} class Store { static install(database: unknown) { ${apply} } }`,
      `${make} function install(database: unknown) { ${apply} }`,
      `${make} export const install = (database: unknown) => { ${apply} };`,
    ].map((code) => ({
      code,
      filename: island,
      errors: [{ messageId: 'apply' }],
    })),
  });
});

test('the apply of a declaration inside @zukhruf/database passes, as root ADR 0016 makes the database provision each store; the same apply in another package is reported', async () => {
  await using fixture = await workspace();
  const code = `import { PostgresDeclaration } from '@zukhruf/schema-drift'; export async function provision(session: unknown, statements: readonly string[]) { await new PostgresDeclaration(statements).apply(session, { rows: 'keep' }); }`;

  typedRuleTester(fixture.root).run('no-runtime-ddl', rule, {
    valid: [{ code, filename: fixture.path('packages/database/src/case.ts') }],
    invalid: [
      {
        code,
        filename: fixture.path('packages/island/src/case.ts'),
        errors: [{ messageId: 'apply' }],
      },
    ],
  });
});

test('statements that flow into the provision of a database of @zukhruf/database pass, in place, through a const and through the Database union; the same statements anywhere else are reported', async () => {
  await using fixture = await workspace();
  const filename = fixture.path('packages/island/src/case.ts');
  const jobs = `{ name: 'jobs', statements: ['CREATE TABLE jobs (id INTEGER)'] }`;
  const sqlite = `import type { SqliteDatabase } from '@zukhruf/database/sqlite'; declare const database: SqliteDatabase;`;

  typedRuleTester(fixture.root).run('no-runtime-ddl', rule, {
    valid: [
      `${sqlite} database.provision(${jobs}, { rows: 'keep' });`,
      `${sqlite} const JOBS = ${jobs}; export class Store { read() { database.provision(JOBS, { rows: 'replace' }); } }`,
      `import type { Database } from '@zukhruf/database'; const JOBS = ${jobs}; export async function read(database: Database) { await database.provision(JOBS, { rows: 'keep' }); }`,
    ].map((code) => ({ code, filename })),
    invalid: [
      {
        code: `${sqlite} export const JOBS = ${jobs};`,
        filename,
        errors: ddl('CREATE', 'TABLE'),
      },
      {
        code: `class Pool { provision(declaration: unknown, options: unknown): void {} } new Pool().provision(${jobs}, { rows: 'keep' });`,
        filename,
        errors: ddl('CREATE', 'TABLE'),
      },
    ],
  });
});
