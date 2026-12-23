import { type Collector, inServer } from './collector.ts';

/** Runs `psql` in the server's container. */
export const postgres: Collector = {
  kind: 'postgres',
  execute: inServer(
    'exec psql -U "${POSTGRES_USER:-postgres}" -d postgres -v ON_ERROR_STOP=1 -At -c "$1"',
  ),
  credential: { variable: 'POSTGRES_USER', fallback: 'postgres' },
  command: (user, sql) => [
    'psql',
    '-U',
    user,
    '-d',
    'postgres',
    '-At',
    '-c',
    sql,
  ],
  drop: (name) => `DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`,
};
