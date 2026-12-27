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
    {
      title:
        'SqlServerConnection leaves an import from before, between and after the classes that take their new names',
      before: `import { type SqlServerConnection, SqlServerDataSource, type SqlServerConnection as Connection, type SqlServerTransaction } from '@zukhruf/sql/mssql';

export type Borrow = (source: SqlServerDataSource, transaction: SqlServerTransaction) => SqlServerConnection | Connection;
`,
      after: `import { MssqlDataSource, type MssqlTransaction } from '@zukhruf/sql/mssql';
import type { SqlServerConnection, SqlServerConnection as Connection } from '@zukhruf/sql/sqlserver';

export type Borrow = (source: MssqlDataSource, transaction: MssqlTransaction) => SqlServerConnection | Connection;
`,
      info: [
        `1 imports MssqlDataSource from '@zukhruf/sql/mssql' in place of SqlServerDataSource, and renames its 1 use in the file`,
        `1 imports MssqlTransaction from '@zukhruf/sql/mssql' in place of SqlServerTransaction, and renames its 1 use in the file`,
        `1 imports SqlServerConnection from '@zukhruf/sql/sqlserver', no longer from '@zukhruf/sql/mssql'`,
        `1 imports SqlServerConnection from '@zukhruf/sql/sqlserver', no longer from '@zukhruf/sql/mssql'`,
      ],
    },
    {
      title:
        'an import whose new name the file has already keeps its old name as an alias, and so its uses, while SqlServerConnection moves',
      before: `import { SqlServerDataSource, type SqlServerConnection } from '@zukhruf/sql/mssql';

export class MssqlDataSource {
  readonly source = new SqlServerDataSource({ server: 'localhost' });
  connection?: SqlServerConnection;
}
`,
      after: `import { MssqlDataSource as SqlServerDataSource } from '@zukhruf/sql/mssql';
import type { SqlServerConnection } from '@zukhruf/sql/sqlserver';

export class MssqlDataSource {
  readonly source = new SqlServerDataSource({ server: 'localhost' });
  connection?: SqlServerConnection;
}
`,
      info: [
        `1 imports MssqlDataSource as SqlServerDataSource from '@zukhruf/sql/mssql' in place of SqlServerDataSource, and its uses in the file keep that name`,
        `1 imports SqlServerConnection from '@zukhruf/sql/sqlserver', no longer from '@zukhruf/sql/mssql'`,
      ],
    },
    {
      title: 'an alias that is the new name goes',
      before: `import { SqlServerDataSource as MssqlDataSource } from '@zukhruf/sql/mssql';

export const source = new MssqlDataSource({ server: 'localhost' });
`,
      after: `import { MssqlDataSource } from '@zukhruf/sql/mssql';

export const source = new MssqlDataSource({ server: 'localhost' });
`,
      info: [
        `1 imports MssqlDataSource from '@zukhruf/sql/mssql' in place of SqlServerDataSource`,
      ],
    },
    {
      title:
        'a class read through an import(), a namespace import or a type import() is read by its new name',
      before: `import * as sql from '@zukhruf/sql/mssql';

const { SqlServerDataSource } = await import('@zukhruf/sql/mssql');
export const sources = [
  new SqlServerDataSource({ server: 'localhost' }),
  new sql.SqlServerDataSource({ server: 'localhost' }),
];
export type Transaction = import('@zukhruf/sql/mssql').SqlServerTransaction;
`,
      after: `import * as sql from '@zukhruf/sql/mssql';

const { MssqlDataSource: SqlServerDataSource } = await import('@zukhruf/sql/mssql');
export const sources = [
  new SqlServerDataSource({ server: 'localhost' }),
  new sql.MssqlDataSource({ server: 'localhost' }),
];
export type Transaction = import('@zukhruf/sql/mssql').MssqlTransaction;
`,
      info: [
        `3 reads MssqlDataSource of '@zukhruf/sql/mssql' in place of SqlServerDataSource`,
        `6 reads MssqlDataSource of '@zukhruf/sql/mssql' in place of SqlServerDataSource`,
        `8 reads MssqlTransaction of '@zukhruf/sql/mssql' in place of SqlServerTransaction`,
      ],
    },
    {
      title: 'an augmentation of a class declares its new name',
      before: `declare module '@zukhruf/sql/mssql' {
  interface SqlServerDataSource {
    readonly region: string;
  }
}
export {};
`,
      after: `declare module '@zukhruf/sql/mssql' {
  interface MssqlDataSource {
    readonly region: string;
  }
}
export {};
`,
      info: [
        `2 declares MssqlDataSource of '@zukhruf/sql/mssql' in place of SqlServerDataSource`,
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
const changed = `MssqlDataSource in place of SqlServerDataSource and MssqlTransaction in place of SqlServerTransaction, and take SqlServerConnection from '@zukhruf/sql/sqlserver', by hand.`;

void test.each(
  [
    {
      code: `export const load = () => import('@zukhruf/sql/mssql');
`,
      warning: `1 exports or passes on the whole of '@zukhruf/sql/mssql', so it stays; where the code that takes it reads an old name, read ${changed}`,
    },
    {
      code: `export type Source = Pick<typeof import('@zukhruf/sql/mssql'), 'SqlServerDataSource'>;
`,
      warning: `1 exports or passes on the whole of '@zukhruf/sql/mssql', so it stays; where the code that takes it reads an old name, read ${changed}`,
    },
    {
      code: `import * as sql from '@zukhruf/sql/mssql';

export const read = (key: 'SqlServerDataSource') => sql[key];
`,
      warning: `3 reads '@zukhruf/sql/mssql' by a key that is no plain name, so it stays; where the key is an old name, read ${changed}`,
    },
    {
      code: `import * as sql from '@zukhruf/sql/mssql';

export const Source = (sql as any).SqlServerDataSource;
`,
      warning: `3 reads '@zukhruf/sql/mssql' through a cast, which hides its names from the rename, so it stays; where an old name is read through it, read ${changed}`,
    },
    {
      code: `const { SqlServerDataSource } = require('@zukhruf/sql/mssql');
`,
      warning: `1 loads '@zukhruf/sql/mssql' with a require() that the rename cannot follow, so it stays; where an old name is read from its value, read ${changed}`,
    },
    {
      code: `export const code = "import { SqlServerDataSource } from '@zukhruf/sql/mssql'";
`,
      warning: `1 has a text or a comment that names '@zukhruf/sql/mssql' with SqlServerDataSource or SqlServerTransaction, so it stays; where it means an export of the module, write ${changed}`,
    },
    {
      code: `mock.module('@zukhruf/sql/mssql', () => ({ SqlServerDataSource: class {} }));
`,
      warning: `1 names '@zukhruf/sql/mssql' in a string, so it stays; where the code around it has an old name, write ${changed}`,
    },
    {
      code: `export const code = (name: string) => \`import { SqlServerDataSource } from '@zukhruf/sql/mssql';
import { \${name} } from '@zukhruf/sql/mssql';\`;
`,
      warning: `1 has a text or a comment that names '@zukhruf/sql/mssql' with SqlServerDataSource or SqlServerTransaction, so it stays; where it means an export of the module, write ${changed}`,
    },
    {
      code: `declare module '@zukhruf/sql/mssql' {
  interface SqlServerDataSource {}
}
export class MssqlDataSource {}
`,
      warning: `1 has a declare module of '@zukhruf/sql/mssql', or an import or a re-export of it inside a block, so it stays; where an old name is in it, write ${changed}`,
    },
    {
      code: `export type Borrowed = import('@zukhruf/sql/mssql').SqlServerConnection;
`,
      warning: `1 names SqlServerConnection as import('@zukhruf/sql/mssql').SqlServerConnection, which '@zukhruf/sql/mssql' no longer exports, so it stays; import SqlServerConnection from '@zukhruf/sql/sqlserver' by hand.`,
    },
    {
      code: `/** @import { SqlServerTransaction, SqlServerDataSourceOptions } from '@zukhruf/sql/mssql' */
export const port = 1433;
`,
      warning: `1 has a text or a comment that names '@zukhruf/sql/mssql' with SqlServerDataSource or SqlServerTransaction, so it stays; where it means an export of the module, write ${changed}`,
    },
    {
      code: `declare module '@acme/app' {
  export { SqlServerDataSource } from '@zukhruf/sql/mssql';
}
export {};
`,
      warning: `2 has a declare module of '@zukhruf/sql/mssql', or an import or a re-export of it inside a block, so it stays; where an old name is in it, write ${changed}`,
    },
    {
      code: `declare module '@acme/app' {
  export { SqlServerDataSource, type SqlServerConnection } from '@zukhruf/sql/mssql';
}
export {};
`,
      warning: `2 has a declare module of '@zukhruf/sql/mssql', or an import or a re-export of it inside a block, so it stays; where an old name is in it, write ${changed}`,
    },
    {
      code: `declare module '@zukhruf/sql/mssql' {
  interface SqlServerConnection {}
}
export {};
`,
      warning: `1 names SqlServerConnection in a declare module block of '@zukhruf/sql/mssql', so it stays; where it declares SqlServerConnection, declare it in '@zukhruf/sql/sqlserver' by hand.`,
    },
    {
      code: `export import sql = require('@zukhruf/sql/mssql');
`,
      warning: `1 exports or passes on the whole of '@zukhruf/sql/mssql', so it stays; where the code that takes it reads an old name, read ${changed}`,
    },
    {
      code: `/** @import { SqlServerConnection } from '@zukhruf/sql/mssql' */
export const port = 1433;
`,
      warning: `1 names SqlServerConnection of '@zukhruf/sql/mssql' in a JSDoc @import, so it stays; import SqlServerConnection from '@zukhruf/sql/sqlserver' by hand.`,
    },
    {
      code: `export const entry = import.meta.resolve('@zukhruf/sql/mssql');
`,
      warning: `1 names '@zukhruf/sql/mssql' in a string, so it stays; where the code around it has an old name, write ${changed}`,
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
      code: `export * from '@zukhruf/sql/mssql';
`,
      warning: `1 re-exports every name of '@zukhruf/sql/mssql', which no longer exports SqlServerDataSource and SqlServerTransaction, so it stays; where a module takes an old name from this file, take ${changed}`,
    },
    {
      code: `export * as sql from '@zukhruf/sql/mssql';
`,
      warning: `1 re-exports every name of '@zukhruf/sql/mssql', which no longer exports SqlServerDataSource and SqlServerTransaction, so it stays; where a module takes an old name from this file, take ${changed}`,
    },
    {
      code: `/// <reference types="@zukhruf/sql/mssql" />
export const port = 1433;
`,
      warning: `1 loads the types of '@zukhruf/sql/mssql' with a reference directive, so it stays; where an old name is read through them, read ${changed}`,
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

test('a class of an import in a declare module block takes its new name, and SqlServerConnection of it stays with a next step', async () => {
  const tree = generatorTree();
  const path = 'libs/store/src/app.ts';
  tree.write(
    path,
    `declare module '@acme/app' {
  import { SqlServerDataSource, type SqlServerConnection, SqlServerDataSourceOptions } from '@zukhruf/sql/mssql';
}
`,
  );

  const { nextSteps } = await renameMssqlClasses(tree);

  assert.equal(
    tree.read(path, 'utf8'),
    `declare module '@acme/app' {
  import { MssqlDataSource, type SqlServerConnection, SqlServerDataSourceOptions } from '@zukhruf/sql/mssql';
}
`,
  );
  assert.deepEqual(nextSteps, [
    `${prefix} ${path}:2 names SqlServerConnection of '@zukhruf/sql/mssql' in a declare module block, so it stays; import SqlServerConnection from '@zukhruf/sql/sqlserver' by hand.`,
    `${prefix} ${path}:2 imports MssqlDataSource from '@zukhruf/sql/mssql' in place of SqlServerDataSource`,
  ]);
});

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
      'libs/store/src/shadow.ts',
      `import * as sql from '@zukhruf/sql/mssql';

export const close = (sql: Registry) => sql.SqlServerDataSource;
export const Source = sql.MssqlDataSource;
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
