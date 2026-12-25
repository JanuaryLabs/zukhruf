import assert from 'node:assert/strict';
import { join } from 'node:path';

import { test } from '@zukhruf/parameterized-test';
import { TypeScriptConsumer } from '@zukhruf/testing/typescript';

// The test target builds dist first, so the host reads the declarations that
// npm ships.
const modules = join(import.meta.dirname, '../../../node_modules');
const typescript = new TypeScriptConsumer();

const DRIVERS = [
  'mssql',
  'tedious',
  '@types/mssql',
  'pg',
  '@types/pg',
  'postgres',
];

void test.each(
  [
    {
      entry: '@zukhruf/database',
      exports: ['Database', 'DatabaseTransaction'],
    },
    {
      entry: '@zukhruf/database/postgres',
      exports: ['PostgresDatabase', 'PostgresDatabaseTransaction'],
    },
    {
      entry: '@zukhruf/database/sqlserver',
      exports: ['SqlServerDatabase', 'SqlServerDatabaseTransaction'],
    },
    {
      entry: '@zukhruf/database/sqlite',
      exports: ['SqliteDatabase', 'SqliteDatabaseTransaction'],
    },
  ],
  ({ entry, exports }) =>
    test(`the declarations of ${entry} type-check without skipLibCheck in a host that installs no driver (${DRIVERS.join(', ')}), and it exports ${exports.join(', ')} (#9192)`, async () => {
      // Arrange: every export of the entry, so each declaration it reaches
      // loads, and each export by its name.
      await using host = await typescript.project({
        modules,
        notInstalled: DRIVERS,
        files: {
          'host.ts': `import * as entry from '${entry}';\nexport type Entry = typeof entry;\nexport type Exports = [${exports.map((name) => `entry.${name}`).join(', ')}];\n`,
        },
      });

      // Act
      const diagnostics = await host.diagnostics();

      // Assert
      assert.deepEqual(diagnostics, []);
    }),
);
