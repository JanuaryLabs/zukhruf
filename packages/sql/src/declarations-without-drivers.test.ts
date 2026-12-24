import assert from 'node:assert/strict';
import { join } from 'node:path';

import { test } from '@zukhruf/parameterized-test';
import { TypeScriptConsumer } from '@zukhruf/testing/typescript';

// The test target builds dist first, so the host reads the declarations that
// npm ships.
const modules = join(import.meta.dirname, '../../../node_modules');
const typescript = new TypeScriptConsumer();

const SQL_SERVER = ['mssql', 'tedious', '@types/mssql'];
const PG = ['pg', '@types/pg'];
const POSTGRES_JS = ['postgres'];

void test.each(
  [
    {
      entry: 'sqlserver',
      withheld: [...SQL_SERVER, ...PG, ...POSTGRES_JS],
      ports: [
        'SqlServerQueryable',
        'SqlServerDataSource',
        'SqlServerConnection',
        'SqlServerTransaction',
      ],
    },
    {
      entry: 'postgres',
      withheld: [...SQL_SERVER, ...PG, ...POSTGRES_JS],
      ports: ['PostgresQueryable', 'PostgresDataSource', 'PostgresConnection'],
    },
    { entry: 'mssql', withheld: [...PG, ...POSTGRES_JS], ports: [] },
    { entry: 'pg', withheld: [...SQL_SERVER, ...POSTGRES_JS], ports: [] },
    { entry: 'postgres-js', withheld: [...SQL_SERVER, ...PG], ports: [] },
  ],
  ({ entry, withheld, ports }) =>
    test(`the declarations of ./${entry} type-check without skipLibCheck in a host that installs none of ${withheld.join(', ')}${ports.length === 0 ? '' : `, and it exports ${ports.join(', ')}`} (#9214, #9192)`, async () => {
      // Arrange: every export of the entry, so each declaration it reaches
      // loads, and each port by its name.
      await using host = await typescript.project({
        modules,
        notInstalled: withheld,
        files: {
          'host.ts': `import * as entry from '@zukhruf/sql/${entry}';\nexport type Entry = typeof entry;\nexport type Ports = [${ports.map((port) => `entry.${port}`).join(', ')}];\n`,
        },
      });

      // Act
      const diagnostics = await host.diagnostics();

      // Assert
      assert.deepEqual(diagnostics, []);
    }),
);
