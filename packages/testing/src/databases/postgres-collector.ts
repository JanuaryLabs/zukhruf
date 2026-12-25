import { type DatabaseCollector, inServer } from './collector.ts';

/** Runs `psql` in the server's container. */
export const postgres: DatabaseCollector = {
  kind: 'postgres',
  execute: inServer(
    'exec psql -U "${POSTGRES_USER:-postgres}" -d postgres -v ON_ERROR_STOP=1 -At -c "$1"',
  ),
  drop: (name) => `DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`,
};
