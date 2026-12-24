import assert from 'node:assert/strict';

import { describe, test } from '@zukhruf/parameterized-test';

import {
  type RuleUnderTest,
  reportedLines,
} from '../testing/reported-lines.ts';

const RULE: RuleUnderTest = {
  id: 'tests/no-backing-service-import',
  configs: ['zukhruf/base', 'zukhruf/tests'],
  workspace: { 'apps/server/package.json': '{ "name": "server" }' },
  message:
    /reaches a database or a container behind it\. Start the services in the harness, and/,
};

// Each test starts processes of its own over a workspace of its own, so the
// tests run at the same time.
describe('no-backing-service-import', () => {
  void test.each(
    [
      {
        kind: 'database driver or client',
        packages: [
          '@zukhruf/sql',
          '@zukhruf/sql/mssql',
          '@zukhruf/database',
          'mssql',
          'pg',
          'postgres',
          'mysql2',
          'mysql2/promise',
          'mariadb',
          'drizzle-orm',
          'drizzle-orm/node-postgres',
          '@prisma/client',
          '@clickhouse/client',
          '@duckdb/node-api',
          '@google-cloud/bigquery',
          'better-sqlite3',
          'node:sqlite',
        ],
      },
      {
        kind: 'Docker client',
        packages: [
          '@zukhruf/docker',
          '@zukhruf/docker-reaper',
          '@zukhruf/docker-lease',
          '@zukhruf/compose-stack',
        ],
      },
      {
        kind: 'fixture of a database or a container',
        packages: [
          '@zukhruf/testing/docker',
          '@zukhruf/testing/postgres',
          '@zukhruf/testing/mysql',
          '@zukhruf/testing/mariadb',
          '@zukhruf/testing/sqlserver',
          '@zukhruf/testing/clickhouse',
          '@zukhruf/testing/sqlite',
          '@zukhruf/testing/duckdb',
          '@zukhruf/testing/bigquery',
        ],
      },
    ],
    ({ kind, packages }) =>
      test(`each ${kind} is reported`, async () => {
        // Act
        const lines = await reportedLines(
          RULE,
          'apps/server/src/orders.test.ts',
          packages.map((name) => `export * from '${name}';`),
        );

        // Assert
        assert.deepEqual(
          lines.map((line) => packages[line - 1]),
          packages,
        );
      }),
  );

  test('a static, a type-only and a dynamic import are reported', async () => {
    // Act
    const lines = await reportedLines(RULE, 'apps/server/src/orders.test.ts', [
      `import { Client } from 'pg';`,
      `import type { Pool } from 'pg';`,
      `export const lazy = await import('pg');`,
      `export { Client };`,
      `export type { Pool };`,
    ]);

    // Assert
    assert.deepEqual(lines, [1, 2, 3]);
  });

  test('the fixtures of @zukhruf/testing that give no service, and a package whose name only starts with a banned one, are not reported', async () => {
    // Act
    const lines = await reportedLines(RULE, 'apps/server/src/orders.test.ts', [
      `export * from '@zukhruf/testing/async';`,
      `export * from '@zukhruf/testing/clock';`,
      `export * from '@zukhruf/testing/oidc';`,
      `export * from 'pg-connection-string';`,
    ]);

    // Assert
    assert.deepEqual(lines, []);
  });
});
