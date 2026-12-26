import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import { generatorTree } from '../../testing/generator-tree.ts';
import moveSqlDriversToSubpaths from './move-sql-drivers-to-subpaths.ts';

const prefix = 'move-sql-drivers-to-subpaths:';

void test.each(
  [
    {
      title:
        'a value import of SqlServerDataSource moves to @zukhruf/sql/mssql whole',
      before: `import { SqlServerDataSource } from '@zukhruf/sql/sqlserver';

export const source = new SqlServerDataSource({ server: 'localhost' });
`,
      after: `import { SqlServerDataSource } from '@zukhruf/sql/mssql';

export const source = new SqlServerDataSource({ server: 'localhost' });
`,
      info: [
        `1 imports SqlServerDataSource from '@zukhruf/sql/mssql', no longer from '@zukhruf/sql/sqlserver'`,
      ],
    },
    {
      title:
        'an import that mixes a moved class with port names splits, and the port keeps the names that stay',
      before: `import { SqlServerDataSource, SqlServerError, type SqlServerQueryable } from '@zukhruf/sql/sqlserver';
`,
      after: `import { SqlServerError, type SqlServerQueryable } from '@zukhruf/sql/sqlserver';
import { SqlServerDataSource } from '@zukhruf/sql/mssql';
`,
      info: [
        `1 imports SqlServerDataSource from '@zukhruf/sql/mssql', no longer from '@zukhruf/sql/sqlserver'`,
      ],
    },
    {
      title:
        'the port import left with types alone becomes import type, and a multi-line import moves too',
      before: `import {
  NodePostgresQueryable,
  type PostgresQueryable,
} from '@zukhruf/sql/postgres';
`,
      after: `import type { PostgresQueryable } from '@zukhruf/sql/postgres';
import { NodePostgresQueryable } from '@zukhruf/sql/pg';
`,
      info: [
        `1 imports NodePostgresQueryable from '@zukhruf/sql/pg', no longer from '@zukhruf/sql/postgres'`,
      ],
    },
    {
      title:
        'NodePostgresQueryable and PostgresJsQueryable of one import go to @zukhruf/sql/pg and @zukhruf/sql/postgres-js, and the empty port import goes',
      before: `import { NodePostgresQueryable, PostgresJsQueryable } from '@zukhruf/sql/postgres';
`,
      after: `import { NodePostgresQueryable } from '@zukhruf/sql/pg';
import { PostgresJsQueryable } from '@zukhruf/sql/postgres-js';
`,
      info: [
        `1 imports NodePostgresQueryable from '@zukhruf/sql/pg', no longer from '@zukhruf/sql/postgres'`,
        `1 imports PostgresJsQueryable from '@zukhruf/sql/postgres-js', no longer from '@zukhruf/sql/postgres'`,
      ],
    },
    {
      title:
        'a moved name joins the import of its driver entry that comes later in the file, which then stands where the port import stood',
      before: `import { SqlServerDataSource } from '@zukhruf/sql/sqlserver';
import { open } from '@zukhruf/sqlite-open';
import { SqlServerTransaction } from '@zukhruf/sql/mssql';
`,
      after: `import { SqlServerTransaction, SqlServerDataSource } from '@zukhruf/sql/mssql';
import { open } from '@zukhruf/sqlite-open';
`,
      info: [
        `1 imports SqlServerDataSource from '@zukhruf/sql/mssql', no longer from '@zukhruf/sql/sqlserver'`,
      ],
    },
    {
      title:
        'a moved name joins the import of its driver entry that comes first in the file, and the port import keeps its other names',
      before: `import { SqlServerTransaction } from '@zukhruf/sql/mssql';
import { open } from '@zukhruf/sqlite-open';
import { SqlServerDataSource, quoteIdentifier } from '@zukhruf/sql/sqlserver';
`,
      after: `import { SqlServerTransaction, SqlServerDataSource } from '@zukhruf/sql/mssql';
import { open } from '@zukhruf/sqlite-open';
import { quoteIdentifier } from '@zukhruf/sql/sqlserver';
`,
      info: [
        `3 imports SqlServerDataSource from '@zukhruf/sql/mssql', no longer from '@zukhruf/sql/sqlserver'`,
      ],
    },
    {
      title: 'an alias of a moved name stays its alias',
      before: `import { SqlServerDataSource as Source, type SqlServerDataSourceOptions as Options, SqlServerError } from '@zukhruf/sql/sqlserver';
`,
      after: `import { SqlServerError } from '@zukhruf/sql/sqlserver';
import { SqlServerDataSource as Source, type SqlServerDataSourceOptions as Options } from '@zukhruf/sql/mssql';
`,
      info: [
        `1 imports SqlServerDataSource and SqlServerDataSourceOptions from '@zukhruf/sql/mssql', no longer from '@zukhruf/sql/sqlserver'`,
      ],
    },
    {
      title:
        'a type-only import moves as a type-only import, in the quotes of the file',
      before: `import type { SqlServerConnectionStringOptions, SqlServerRow } from "@zukhruf/sql/sqlserver";
`,
      after: `import type { SqlServerRow } from "@zukhruf/sql/sqlserver";
import type { SqlServerConnectionStringOptions } from "@zukhruf/sql/mssql";
`,
      info: [
        `1 imports SqlServerConnectionStringOptions from '@zukhruf/sql/mssql', no longer from '@zukhruf/sql/sqlserver'`,
      ],
    },
    {
      title:
        'a type-only import that joins a value import of its driver entry reads type there, and a moved name it already has is not added twice',
      before: `import type { SqlServerTransaction, SqlServerDataSource } from '@zukhruf/sql/sqlserver';
import { SqlServerDataSource } from '@zukhruf/sql/mssql';
`,
      after: `import { SqlServerDataSource, type SqlServerTransaction } from '@zukhruf/sql/mssql';
`,
      info: [
        `1 imports SqlServerTransaction and SqlServerDataSource from '@zukhruf/sql/mssql', no longer from '@zukhruf/sql/sqlserver'`,
      ],
    },
    {
      title:
        'a value import that joins a type-only import of its driver entry turns it into a value import with its types marked',
      before: `import type { SqlServerDataSourceOptions } from '@zukhruf/sql/mssql';
import { SqlServerDataSource } from '@zukhruf/sql/sqlserver';
`,
      after: `import { type SqlServerDataSourceOptions, SqlServerDataSource } from '@zukhruf/sql/mssql';
`,
      info: [
        `2 imports SqlServerDataSource from '@zukhruf/sql/mssql', no longer from '@zukhruf/sql/sqlserver'`,
      ],
    },
    {
      title:
        'two port imports of one file move into one import of the driver entry',
      before: `import { SqlServerDataSource } from '@zukhruf/sql/sqlserver';
import type { SqlServerTransaction } from '@zukhruf/sql/sqlserver';
`,
      after: `import { SqlServerDataSource, type SqlServerTransaction } from '@zukhruf/sql/mssql';
`,
      info: [
        `1 imports SqlServerDataSource from '@zukhruf/sql/mssql', no longer from '@zukhruf/sql/sqlserver'`,
        `2 imports SqlServerTransaction from '@zukhruf/sql/mssql', no longer from '@zukhruf/sql/sqlserver'`,
      ],
    },
    {
      title:
        'a re-export of moved names moves to their driver entries, and export type stays export type',
      before: `export { SqlServerDataSource, SqlServerError } from '@zukhruf/sql/sqlserver';
export type { PostgresJsQueryable } from '@zukhruf/sql/postgres';
`,
      after: `export { SqlServerError } from '@zukhruf/sql/sqlserver';
export { SqlServerDataSource } from '@zukhruf/sql/mssql';
export type { PostgresJsQueryable } from '@zukhruf/sql/postgres-js';
`,
      info: [
        `1 re-exports SqlServerDataSource from '@zukhruf/sql/mssql', no longer from '@zukhruf/sql/sqlserver'`,
        `2 re-exports PostgresJsQueryable from '@zukhruf/sql/postgres-js', no longer from '@zukhruf/sql/postgres'`,
      ],
    },
    {
      title:
        'a re-export joins the re-export of its driver entry, and an import of the same name is no re-export',
      before: `import { NodePostgresQueryable } from '@zukhruf/sql/pg';
export { NodePostgresQueryable as Queryable } from '@zukhruf/sql/postgres';
export { quoteIdentifier } from '@zukhruf/sql/pg';
`,
      after: `import { NodePostgresQueryable } from '@zukhruf/sql/pg';
export { quoteIdentifier, NodePostgresQueryable as Queryable } from '@zukhruf/sql/pg';
`,
      info: [
        `2 re-exports NodePostgresQueryable from '@zukhruf/sql/pg', no longer from '@zukhruf/sql/postgres'`,
      ],
    },
    {
      title:
        'an import of a driver entry that names nothing stays, and a moved name gets an import of its own beside it',
      before: `import {} from '@zukhruf/sql/mssql';
import { SqlServerDataSource } from '@zukhruf/sql/sqlserver';
`,
      after: `import {} from '@zukhruf/sql/mssql';
import { SqlServerDataSource } from '@zukhruf/sql/mssql';
`,
      info: [
        `2 imports SqlServerDataSource from '@zukhruf/sql/mssql', no longer from '@zukhruf/sql/sqlserver'`,
      ],
    },
  ],
  ({ title, before, after, info }) =>
    test(`${title}, and a second run changes nothing`, async () => {
      const tree = generatorTree();
      const path = 'libs/store/src/store.ts';
      tree.write(path, before);

      const { nextSteps } = await moveSqlDriversToSubpaths(tree);

      assert.equal(tree.read(path, 'utf8'), after);
      assert.deepEqual(
        nextSteps,
        info.map((line) => `${prefix} ${path}:${line}`),
      );

      const { nextSteps: again } = await moveSqlDriversToSubpaths(tree);

      assert.equal(tree.read(path, 'utf8'), after);
      assert.deepEqual(again, []);
    }),
);

const sqlServerHomes = `SqlServerDataSource, SqlServerTransaction, SqlServerDataSourceOptions and SqlServerConnectionStringOptions from '@zukhruf/sql/mssql'`;
const sqlServerNames = `SqlServerDataSource, SqlServerTransaction, SqlServerDataSourceOptions or SqlServerConnectionStringOptions`;
const postgresHomes = `NodePostgresQueryable from '@zukhruf/sql/pg' and PostgresJsQueryable from '@zukhruf/sql/postgres-js'`;
const postgresNames = `NodePostgresQueryable or PostgresJsQueryable`;

void test.each(
  [
    {
      code: `const { SqlServerDataSource } = await import('@zukhruf/sql/sqlserver');
`,
      warning: `1 loads '@zukhruf/sql/sqlserver' with import(), so it stays; where it reads ${sqlServerNames}, import ${sqlServerHomes} by hand.`,
    },
    {
      code: `await run(\`
const { SqlServerDataSource } = await import('@zukhruf/sql/sqlserver');
\`);
`,
      warning: `1 names '@zukhruf/sql/sqlserver' in a string, so it stays; where it imports ${sqlServerNames}, import ${sqlServerHomes} by hand.`,
    },
    {
      code: `await run(\`import { \${name} } from '@zukhruf/sql/postgres';\`);
`,
      warning: `1 names '@zukhruf/sql/postgres' in a string, so it stays; where it imports ${postgresNames}, import ${postgresHomes} by hand.`,
    },
    {
      code: `export const packages = { SQL: '@zukhruf/sql/postgres' };
`,
      warning: `1 names '@zukhruf/sql/postgres' in a string, so it stays; where it imports ${postgresNames}, import ${postgresHomes} by hand.`,
    },
    {
      code: `import * as sql from '@zukhruf/sql/sqlserver';

export const source = new sql.SqlServerDataSource({ server: 'localhost' });
`,
      warning: `3 reads SqlServerDataSource through a namespace import of '@zukhruf/sql/sqlserver', which no longer exports it, so it stays; import SqlServerDataSource from '@zukhruf/sql/mssql' by hand.`,
    },
    {
      code: `import type * as postgres from '@zukhruf/sql/postgres';

export type Queryable = postgres.PostgresJsQueryable;
`,
      warning: `3 reads PostgresJsQueryable through a namespace import of '@zukhruf/sql/postgres', which no longer exports it, so it stays; import PostgresJsQueryable from '@zukhruf/sql/postgres-js' by hand.`,
    },
    {
      code: `export type Sql = typeof import('@zukhruf/sql/sqlserver');
`,
      warning: `1 names the module '@zukhruf/sql/sqlserver' in a type, so it stays; where it reads ${sqlServerNames}, name ${sqlServerHomes} by hand.`,
    },
    {
      code: `export type Source = import('@zukhruf/sql/sqlserver').SqlServerDataSource;
`,
      warning: `1 names SqlServerDataSource as import('@zukhruf/sql/sqlserver').SqlServerDataSource, which '@zukhruf/sql/sqlserver' no longer exports, so it stays; write import('@zukhruf/sql/mssql').SqlServerDataSource by hand.`,
    },
    {
      code: `export * from '@zukhruf/sql/postgres';
`,
      warning: `1 re-exports every name of '@zukhruf/sql/postgres', which no longer exports NodePostgresQueryable and PostgresJsQueryable, so it stays; re-export ${postgresHomes} by hand.`,
    },
    {
      code: `export * as sql from '@zukhruf/sql/sqlserver';
`,
      warning: `1 re-exports every name of '@zukhruf/sql/sqlserver', which no longer exports SqlServerDataSource, SqlServerTransaction, SqlServerDataSourceOptions and SqlServerConnectionStringOptions, so it stays; re-export ${sqlServerHomes} by hand.`,
    },
    {
      code: `declare module '@acme/app' {
  export { NodePostgresQueryable, PostgresJsQueryable, PostgresError } from '@zukhruf/sql/postgres';
}
`,
      warning: `2 names NodePostgresQueryable and PostgresJsQueryable of '@zukhruf/sql/postgres' in a declare module block, so it stays; name ${postgresHomes} by hand.`,
    },
    {
      code: `/** @import { SqlServerTransaction, SqlServerError } from '@zukhruf/sql/sqlserver' */
export const port = 1433;
`,
      warning: `1 names SqlServerTransaction of '@zukhruf/sql/sqlserver' in a JSDoc @import, so it stays; name SqlServerTransaction from '@zukhruf/sql/mssql' by hand.`,
    },
    {
      code: `/// <reference types="@zukhruf/sql/sqlserver" />
export const port = 1433;
`,
      warning: `1 loads the types of '@zukhruf/sql/sqlserver' with a reference directive, so it stays; where the file reads ${sqlServerNames}, import ${sqlServerHomes} by hand.`,
    },
  ],
  ({ code, warning }) =>
    test(`${warning.slice(2, 90)}… stays, and a next step says what to do by hand`, async () => {
      const tree = generatorTree();
      const path = 'apps/api/src/sql.ts';
      tree.write(path, code);

      const { nextSteps } = await moveSqlDriversToSubpaths(tree);

      assert.equal(tree.read(path, 'utf8'), code);
      assert.deepEqual(nextSteps, [`${prefix} ${path}:${warning}`]);
    }),
);

test('a file that names only port names, a driver entry, or a port through a namespace for a port name, and a file under dist or node_modules, stay as they are', async () => {
  const tree = generatorTree();
  const files = new Map([
    [
      'libs/store/src/ports.ts',
      `import { SqlServerError, type SqlServerQueryable } from '@zukhruf/sql/sqlserver';
import * as postgres from '@zukhruf/sql/postgres';
import { PostgresJsQueryable } from '@zukhruf/sql/postgres-js';
export type { PostgresQueryable } from '@zukhruf/sql/postgres';

export const quote = postgres.quoteIdentifier;
export const entry = '@zukhruf/sql/postgres-js';
`,
    ],
    [
      'libs/store/src/errors.ts',
      `/** @import { SqlServerError } from '@zukhruf/sql/sqlserver' */
declare module '@acme/app' {
  import { SqlServerError } from '@zukhruf/sql/sqlserver';
}
`,
    ],
    [
      'libs/store/dist/store.ts',
      `import { SqlServerDataSource } from '@zukhruf/sql/sqlserver';
`,
    ],
    [
      'libs/store/node_modules/@acme/sql/index.ts',
      `import { NodePostgresQueryable } from '@zukhruf/sql/postgres';
`,
    ],
  ]);
  for (const [path, text] of files) tree.write(path, text);

  const { nextSteps } = await moveSqlDriversToSubpaths(tree);

  for (const [path, text] of files) assert.equal(tree.read(path, 'utf8'), text);
  assert.deepEqual(nextSteps, []);
});
