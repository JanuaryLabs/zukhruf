import { importBanRule } from '../authoring/import-ban.ts';
import { scopedRule } from '../authoring/scoped-rule.ts';
import { isServerTest } from './server-test.ts';

/** Backing service: a service that the app uses over the network (The Twelve-Factor App, factor IV). */
export default scopedRule(
  importBanRule({
    description:
      'Disallow a database driver, a Docker client and their fixtures in a black-box test',
    packages: [
      '@zukhruf/sql',
      '@zukhruf/database',
      '@zukhruf/docker',
      '@zukhruf/docker-reaper',
      '@zukhruf/docker-lease',
      '@zukhruf/compose-stack',
      '@testrig/containers',
      '@testrig/postgres',
      '@testrig/mysql',
      '@testrig/mysql/mariadb',
      '@testrig/sqlserver',
      '@testrig/clickhouse',
      '@testrig/sqlite',
      '@testrig/duckdb',
      '@testrig/bigquery',
      'mssql',
      'pg',
      'postgres',
      'mysql2',
      'mariadb',
      'drizzle-orm',
      '@prisma/client',
      '@clickhouse/client',
      '@duckdb/node-api',
      '@google-cloud/bigquery',
      'better-sqlite3',
      'node:sqlite',
    ],
    message:
      'A black-box test uses the app only from outside, and this import reaches a database or a container behind it. Start the services in the harness, and arrange and assert through the app.',
  }),
  isServerTest,
);
