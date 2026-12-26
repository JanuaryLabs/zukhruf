import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import { generatorTree } from '../../testing/generator-tree.ts';
import renameMssqlClasses from './rename-mssql-classes.ts';

const prefix = 'rename-mssql-classes:';

void test.each(
  [
    {
      title:
        'an import of SqlServerDataSource becomes MssqlDataSource, and so does each use of it in the file',
      before: `import { SqlServerDataSource } from '@zukhruf/sql/mssql';

export const source = new SqlServerDataSource({ server: 'localhost' });

export function close(source: SqlServerDataSource): Promise<void> {
  return source[Symbol.asyncDispose]();
}
`,
      after: `import { MssqlDataSource } from '@zukhruf/sql/mssql';

export const source = new MssqlDataSource({ server: 'localhost' });

export function close(source: MssqlDataSource): Promise<void> {
  return source[Symbol.asyncDispose]();
}
`,
      info: [
        `1 imports MssqlDataSource from '@zukhruf/sql/mssql' in place of SqlServerDataSource, and renames its 2 uses in the file`,
      ],
    },
    {
      title:
        'a type-only import of SqlServerTransaction becomes MssqlTransaction, and a name that stays on @zukhruf/sql/mssql stays',
      before: `import type {
  SqlServerDataSourceOptions,
  SqlServerTransaction,
} from '@zukhruf/sql/mssql';

export type Work = (transaction: SqlServerTransaction) => Promise<void>;
export type Options = SqlServerDataSourceOptions;
`,
      after: `import type {
  SqlServerDataSourceOptions,
  MssqlTransaction,
} from '@zukhruf/sql/mssql';

export type Work = (transaction: MssqlTransaction) => Promise<void>;
export type Options = SqlServerDataSourceOptions;
`,
      info: [
        `3 imports MssqlTransaction from '@zukhruf/sql/mssql' in place of SqlServerTransaction, and renames its 1 use in the file`,
      ],
    },
    {
      title:
        'an aliased import keeps its alias, and only the imported name changes',
      before: `import { SqlServerDataSource as Source, type SqlServerTransaction as Transaction } from '@zukhruf/sql/mssql';

export const source = new Source({ server: 'localhost' });
export type Work = (transaction: Transaction) => Promise<void>;
`,
      after: `import { MssqlDataSource as Source, type MssqlTransaction as Transaction } from '@zukhruf/sql/mssql';

export const source = new Source({ server: 'localhost' });
export type Work = (transaction: Transaction) => Promise<void>;
`,
      info: [
        `1 imports MssqlDataSource as Source from '@zukhruf/sql/mssql' in place of SqlServerDataSource`,
        `1 imports MssqlTransaction as Transaction from '@zukhruf/sql/mssql' in place of SqlServerTransaction`,
      ],
    },
    {
      title:
        'a local of the same name that shadows the import, a property of that name and a string stay; a shorthand property and a local export keep the name they had',
      before: `import { SqlServerDataSource } from '@zukhruf/sql/mssql';

export function wrap(SqlServerDataSource: string) {
  return SqlServerDataSource.length;
}
export const registry = { SqlServerDataSource };
export const read = (sources: { SqlServerDataSource: number }) => sources.SqlServerDataSource;
export const label = 'SqlServerDataSource';
export { SqlServerDataSource };
`,
      after: `import { MssqlDataSource } from '@zukhruf/sql/mssql';

export function wrap(SqlServerDataSource: string) {
  return SqlServerDataSource.length;
}
export const registry = { SqlServerDataSource: MssqlDataSource };
export const read = (sources: { SqlServerDataSource: number }) => sources.SqlServerDataSource;
export const label = 'SqlServerDataSource';
export { MssqlDataSource as SqlServerDataSource };
`,
      info: [
        `1 imports MssqlDataSource from '@zukhruf/sql/mssql' in place of SqlServerDataSource, and renames its 2 uses in the file`,
      ],
    },
    {
      title:
        'a re-export keeps the name the file exported, and an aliased re-export its alias',
      before: `export { SqlServerDataSource, SqlServerTransaction as Transaction } from "@zukhruf/sql/mssql";
`,
      after: `export { MssqlDataSource as SqlServerDataSource, MssqlTransaction as Transaction } from "@zukhruf/sql/mssql";
`,
      info: [
        `1 re-exports MssqlDataSource of '@zukhruf/sql/mssql' as SqlServerDataSource, the name the file exported`,
        `1 re-exports MssqlTransaction as Transaction from '@zukhruf/sql/mssql' in place of SqlServerTransaction`,
      ],
    },
    {
      title:
        'SqlServerConnection of an import with a class moves to a new import type of @zukhruf/sql/sqlserver, in the quotes of the file',
      before: `import { SqlServerDataSource, type SqlServerConnection } from "@zukhruf/sql/mssql";

export type Borrow = (source: SqlServerDataSource) => Promise<SqlServerConnection>;
`,
      after: `import { MssqlDataSource } from "@zukhruf/sql/mssql";
import type { SqlServerConnection } from "@zukhruf/sql/sqlserver";

export type Borrow = (source: MssqlDataSource) => Promise<SqlServerConnection>;
`,
      info: [
        `1 imports MssqlDataSource from '@zukhruf/sql/mssql' in place of SqlServerDataSource, and renames its 1 use in the file`,
        `1 imports SqlServerConnection from '@zukhruf/sql/sqlserver', no longer from '@zukhruf/sql/mssql'`,
      ],
    },
    {
      title:
        'SqlServerConnection, with its alias, joins the value import of @zukhruf/sql/sqlserver as a type, and the import it leaves goes',
      before: `import { quoteIdentifier } from '@zukhruf/sql/sqlserver';
import type { SqlServerConnection as Connection } from '@zukhruf/sql/mssql';
import { open } from '@zukhruf/sqlite-open';

export type Borrowed = Connection;
`,
      after: `import { quoteIdentifier, type SqlServerConnection as Connection } from '@zukhruf/sql/sqlserver';
import { open } from '@zukhruf/sqlite-open';

export type Borrowed = Connection;
`,
      info: [
        `2 imports SqlServerConnection from '@zukhruf/sql/sqlserver', no longer from '@zukhruf/sql/mssql'`,
      ],
    },
    {
      title:
        'SqlServerConnection joins an import type of @zukhruf/sql/sqlserver with no type marker, and leaves the import of a class',
      before: `import type { SqlServerQueryable } from '@zukhruf/sql/sqlserver';
import {
  SqlServerDataSource,
  type SqlServerConnection,
} from '@zukhruf/sql/mssql';
`,
      after: `import type { SqlServerQueryable, SqlServerConnection } from '@zukhruf/sql/sqlserver';
import {
  MssqlDataSource,
} from '@zukhruf/sql/mssql';
`,
      info: [
        `3 imports MssqlDataSource from '@zukhruf/sql/mssql' in place of SqlServerDataSource`,
        `4 imports SqlServerConnection from '@zukhruf/sql/sqlserver', no longer from '@zukhruf/sql/mssql'`,
      ],
    },
    {
      title:
        'an import of SqlServerConnection alone now names @zukhruf/sql/sqlserver, and a re-export of it moves too',
      before: `import type { SqlServerConnection } from '@zukhruf/sql/mssql';
export type { SqlServerConnection as Connection } from '@zukhruf/sql/mssql';

export type Borrowed = SqlServerConnection;
`,
      after: `import type { SqlServerConnection } from '@zukhruf/sql/sqlserver';
export type { SqlServerConnection as Connection } from '@zukhruf/sql/sqlserver';

export type Borrowed = SqlServerConnection;
`,
      info: [
        `1 imports SqlServerConnection from '@zukhruf/sql/sqlserver', no longer from '@zukhruf/sql/mssql'`,
        `2 re-exports SqlServerConnection from '@zukhruf/sql/sqlserver', no longer from '@zukhruf/sql/mssql'`,
      ],
    },
  ],
  ({ title, before, after, info }) =>
    test(`${title}, and a second run changes nothing`, async () => {
      const tree = generatorTree();
      const path = 'libs/store/src/store.ts';
      tree.write(path, before);

      const { nextSteps } = await renameMssqlClasses(tree);

      assert.equal(tree.read(path, 'utf8'), after);
      assert.deepEqual(
        nextSteps,
        info.map((line) => `${prefix} ${path}:${line}`),
      );

      const { nextSteps: again } = await renameMssqlClasses(tree);

      assert.equal(tree.read(path, 'utf8'), after);
      assert.deepEqual(again, []);
    }),
);

const names = `SqlServerDataSource, SqlServerTransaction or SqlServerConnection`;
const steps = `MssqlDataSource in place of SqlServerDataSource and MssqlTransaction in place of SqlServerTransaction, and SqlServerConnection from '@zukhruf/sql/sqlserver'`;

void test.each(
  [
    {
      code: `const { SqlServerDataSource } = await import('@zukhruf/sql/mssql');
`,
      warning: `1 loads '@zukhruf/sql/mssql' with import(), so it stays; where it reads ${names}, read ${steps} by hand.`,
    },
    {
      code: `export const entry = import.meta.resolve('@zukhruf/sql/mssql');
`,
      warning: `1 names '@zukhruf/sql/mssql' in a string, so it stays; where it imports ${names}, import ${steps} by hand.`,
    },
    {
      code: `import * as sql from '@zukhruf/sql/mssql';

export const source = new sql.SqlServerDataSource({ server: 'localhost' });
`,
      warning: `3 reads SqlServerDataSource through a namespace import of '@zukhruf/sql/mssql', which no longer exports it, so it stays; read MssqlDataSource of '@zukhruf/sql/mssql' by hand.`,
    },
    {
      code: `import type * as sql from '@zukhruf/sql/mssql';

export type Borrowed = sql.SqlServerConnection;
`,
      warning: `3 reads SqlServerConnection through a namespace import of '@zukhruf/sql/mssql', which no longer exports it, so it stays; import SqlServerConnection from '@zukhruf/sql/sqlserver' by hand.`,
    },
    {
      code: `export type Sql = typeof import('@zukhruf/sql/mssql');
`,
      warning: `1 names the module '@zukhruf/sql/mssql' in a type, so it stays; where it reads ${names}, name ${steps} by hand.`,
    },
    {
      code: `export type Transaction = import('@zukhruf/sql/mssql').SqlServerTransaction;
`,
      warning: `1 names SqlServerTransaction as import('@zukhruf/sql/mssql').SqlServerTransaction, which '@zukhruf/sql/mssql' no longer exports, so it stays; read MssqlTransaction of '@zukhruf/sql/mssql' by hand.`,
    },
    {
      code: `export * from '@zukhruf/sql/mssql';
`,
      warning: `1 re-exports every name of '@zukhruf/sql/mssql', which no longer exports SqlServerDataSource, SqlServerTransaction and SqlServerConnection, so it stays; where a module reads them through this file, read ${steps} by hand.`,
    },
    {
      code: `export * as sql from '@zukhruf/sql/mssql';
`,
      warning: `1 re-exports every name of '@zukhruf/sql/mssql', which no longer exports SqlServerDataSource, SqlServerTransaction and SqlServerConnection, so it stays; where a module reads them through this file, read ${steps} by hand.`,
    },
    {
      code: `declare module '@acme/app' {
  import { SqlServerDataSource, type SqlServerConnection, SqlServerDataSourceOptions } from '@zukhruf/sql/mssql';
}
`,
      warning: `2 names SqlServerDataSource and SqlServerConnection of '@zukhruf/sql/mssql' in a declare module block, so it stays; read MssqlDataSource of '@zukhruf/sql/mssql' and import SqlServerConnection from '@zukhruf/sql/sqlserver' by hand.`,
    },
    {
      code: `/** @import { SqlServerTransaction, SqlServerDataSourceOptions } from '@zukhruf/sql/mssql' */
export const port = 1433;
`,
      warning: `1 names SqlServerTransaction of '@zukhruf/sql/mssql' in a JSDoc @import, so it stays; read MssqlTransaction of '@zukhruf/sql/mssql' by hand.`,
    },
    {
      code: `/// <reference types="@zukhruf/sql/mssql" />
export const port = 1433;
`,
      warning: `1 loads the types of '@zukhruf/sql/mssql' with a reference directive, so it stays; where the file reads ${names}, read ${steps} by hand.`,
    },
  ],
  ({ code, warning }) =>
    test(`${warning.slice(2, 90)}… stays, and a next step says what to do by hand`, async () => {
      const tree = generatorTree();
      const path = 'apps/api/src/sql.ts';
      tree.write(path, code);

      const { nextSteps } = await renameMssqlClasses(tree);

      assert.equal(tree.read(path, 'utf8'), code);
      assert.deepEqual(nextSteps, [`${prefix} ${path}:${warning}`]);
    }),
);

test('a file that names the ports of @zukhruf/sql/sqlserver, the other names of @zukhruf/sql/mssql or another module, and a file under dist or node_modules, stay as they are', async () => {
  const tree = generatorTree();
  const files = new Map([
    [
      'libs/store/src/ports.ts',
      `import type { SqlServerConnection, SqlServerDataSource, SqlServerTransaction } from '@zukhruf/sql/sqlserver';
import { MssqlDataSource, type SqlServerDataSourceOptions } from '@zukhruf/sql/mssql';
import { SqlServerDataSource as Other } from '@acme/sql/mssql';
import * as mssql from '@zukhruf/sql/mssql';

export type Ports = [SqlServerConnection, SqlServerDataSource, SqlServerTransaction, Other];
export const build = (options: SqlServerDataSourceOptions) => new MssqlDataSource(options);
export const Transaction = mssql.MssqlTransaction;
`,
    ],
    [
      'libs/store/src/source.ts',
      `/** @import { MssqlDataSource } from '@zukhruf/sql/mssql' */
declare module '@acme/app' {
  import { MssqlDataSource } from '@zukhruf/sql/mssql';
}
`,
    ],
    [
      'libs/store/dist/store.ts',
      `import { SqlServerDataSource } from '@zukhruf/sql/mssql';
`,
    ],
    [
      'libs/store/node_modules/@acme/sql/index.ts',
      `import { SqlServerTransaction } from '@zukhruf/sql/mssql';
`,
    ],
  ]);
  for (const [path, text] of files) tree.write(path, text);

  const { nextSteps } = await renameMssqlClasses(tree);

  for (const [path, text] of files) assert.equal(tree.read(path, 'utf8'), text);
  assert.deepEqual(nextSteps, []);
});
