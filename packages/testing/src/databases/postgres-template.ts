import { hash } from 'node:crypto';

import pg from 'pg';

/** The start of the name of each template that the fixture builds. */
export const TEMPLATE_PREFIX = 'zukhruf_template_';

/** The table of the server's postgres database that holds the time of each template's last clone. */
const LEDGER = 'zukhruf_testing_templates';

/**
 * Sets file_copy_method to clone for the session: Postgres 18 then copies the
 * files of a FILE_COPY clone with copy_file_range(), 29 ms in place of 63 ms
 * for a 78 MB template (#5682). A server before 18 has no such parameter and
 * keeps its copy.
 */
const COPY_BY_CLONE = `DO $$ BEGIN PERFORM set_config('file_copy_method', 'clone', false); EXCEPTION WHEN undefined_object THEN NULL; END $$`;

/** The name of the template of `key`: a new key, image or user gives a new template, so no template is stale. */
export function templateName(key: string, image: string, user: string): string {
  return (
    TEMPLATE_PREFIX +
    hash('sha256', JSON.stringify([key, image, user])).slice(0, 32)
  );
}

/** Whether `error` says that a database does not exist: a template that this server never built, or dropped. */
export function isUndefinedDatabase(error: unknown): boolean {
  return error instanceof pg.DatabaseError && error.code === '3D000';
}

/**
 * Creates `name` as a clone of `template`. FILE_COPY writes one WAL record
 * where the default WAL_LOG writes each block of the template: 1,001 MB of WAL
 * for 16 clones of a 78 MB template, on a disk of 2 GB (#5682, #6217).
 */
export async function cloneTemplate(
  session: pg.ClientBase,
  template: string,
  name: string,
): Promise<void> {
  await session.query(COPY_BY_CLONE);
  await session.query(
    `CREATE DATABASE "${name}" TEMPLATE "${template}" STRATEGY FILE_COPY`,
  );
  await session.query(
    `UPDATE ${LEDGER} SET cloned_at = now() WHERE name = $1`,
    [template],
  );
}

/**
 * Holds the build lock of `template` for the session: a session-level
 * advisory lock, which Postgres releases when the session ends, so a builder
 * that dies frees it.
 */
export async function lockTemplate(
  session: pg.ClientBase,
  template: string,
): Promise<void> {
  await session.query('SELECT pg_advisory_lock(hashtext($1))', [
    `${LEDGER}:${template}`,
  ]);
}

/** Whether the server has the database `name`. */
export async function databaseExists(
  session: pg.ClientBase,
  name: string,
): Promise<boolean> {
  const { rowCount } = await session.query(
    'SELECT FROM pg_database WHERE datname = $1',
    [name],
  );
  return rowCount === 1;
}

/**
 * Makes the built database `built` the template `template`. No session can
 * stay on a template, since a clone fails while one does (55006): new sessions
 * are refused first, then the left ones end. The rename, the mark and the row
 * of the ledger are one transaction, so another process sees the template only
 * with its row (#10023): a process that dies before the commit leaves a
 * database whose undo step drops it; after it, the template is whole.
 */
export async function publishTemplate(
  session: pg.ClientBase,
  built: string,
  template: string,
): Promise<void> {
  await session.query(`ALTER DATABASE "${built}" WITH ALLOW_CONNECTIONS false`);
  await session.query(
    'SELECT pg_terminate_backend(pid, 5000) FROM pg_stat_activity WHERE datname = $1',
    [built],
  );
  await session.query('BEGIN');
  try {
    await session.query(`ALTER DATABASE "${built}" RENAME TO "${template}"`);
    await session.query(`ALTER DATABASE "${template}" WITH IS_TEMPLATE true`);
    await session.query(`SELECT pg_advisory_xact_lock(hashtext('${LEDGER}'))`);
    await session.query(
      `CREATE TABLE IF NOT EXISTS ${LEDGER} (name text PRIMARY KEY, cloned_at timestamptz NOT NULL)`,
    );
    await session.query(
      `INSERT INTO ${LEDGER} (name, cloned_at) VALUES ($1, now()) ON CONFLICT (name) DO UPDATE SET cloned_at = now()`,
      [template],
    );
    await session.query('COMMIT');
  } catch (error) {
    await session.query('ROLLBACK');
    throw error;
  }
}

/**
 * Drops the templates cloned least recently, other than `kept`, until the
 * templates take at most `budget` bytes. A clone that runs holds its
 * template, so the drop waits for it; a clone after the drop fails with
 * 3D000, and its fixture builds the template again.
 */
export async function evictTemplates(
  session: pg.ClientBase,
  kept: string,
  budget: number,
): Promise<void> {
  const { rows } = await session.query<{ name: string; bytes: string }>(
    `SELECT d.datname AS name, pg_database_size(d.datname) AS bytes
     FROM pg_database d LEFT JOIN ${LEDGER} l ON l.name = d.datname
     WHERE starts_with(d.datname, $1)
     ORDER BY l.cloned_at ASC NULLS FIRST`,
    [TEMPLATE_PREFIX],
  );
  let total = rows.reduce((sum, { bytes }) => sum + Number(bytes), 0);
  for (const { name, bytes } of rows) {
    if (total <= budget) return;
    if (name === kept) continue;
    try {
      await session.query(`ALTER DATABASE "${name}" WITH IS_TEMPLATE false`);
    } catch (error) {
      if (!isUndefinedDatabase(error)) throw error;
    }
    await session.query(`DROP DATABASE IF EXISTS "${name}"`);
    await session.query(`DELETE FROM ${LEDGER} WHERE name = $1`, [name]);
    total -= Number(bytes);
  }
}
