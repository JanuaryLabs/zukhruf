import type { DatabaseSync } from 'node:sqlite';

import { SchemaDriftError } from '@zukhruf/schema-drift';
import type { Rows } from '@zukhruf/schema-drift';
import { transaction } from '@zukhruf/sqlite-transaction';

import { Release } from './release.ts';
import { queueSchema } from './schema.ts';

// pg-boss's contractor: start() with migrate: false only checks
// (node_modules/pg-boss/dist/index.js:212-217, contractor.js:255-264), and the
// host makes the schema (getConstructionPlans, index.js:33-35). A file that a
// newer release made stays as it is (docs/adr/0004, 0006, 0010).
export class Contractor {
  // The host's install: a file that records a later release stays as it is,
  // and any other file gets this release's schema and records this release.
  static install(database: DatabaseSync, rows: Rows): void {
    // pg-boss reads isInstalled() and schemaVersion() with no lock
    // (contractor.js:83-95), and locks only in create() and migrate()
    // (plans.js:154, :166). A WAL reader does not wait for a writer, so a
    // file that needs no change installs next to the write of another program.
    if (Contractor.#settled(database)) return;
    // The rebuild of pgboss_queue needs foreign keys off, which SQLite cannot
    // change inside a transaction, and the read of the release must share the
    // write lock with the apply. In a transaction of the caller, the keys stay
    // as they are, and the declaration fails before it changes the file.
    const keys =
      !database.isTransaction &&
      Number(database.prepare('PRAGMA foreign_keys').get()?.foreign_keys) === 1;
    if (keys) database.exec('PRAGMA foreign_keys = OFF');
    try {
      transaction(
        database,
        () => {
          const installed = Contractor.#installed(database);
          if (installed?.isAfter(Release.current)) return;
          // eslint-disable-next-line island/no-runtime-ddl -- install is the host's entry point, and start() only checks (queue ADR 0010)
          queueSchema.apply(database, { rows });
          database
            .prepare(
              `INSERT INTO pgboss_version (singleton, version) VALUES (1, ?)
              ON CONFLICT (singleton) DO UPDATE SET version = excluded.version`,
            )
            .run(Release.current.version);
        },
        { mode: 'immediate' },
      );
    } finally {
      if (keys) database.exec('PRAGMA foreign_keys = ON');
    }
  }

  // start()'s check, in one snapshot with no lock. A file that records a
  // later release is accepted as it is, as an older pg-boss runs on a newer
  // schema. Any other file must fit this release's declaration and record a
  // release: the row of pgboss_version is the record that install made the
  // tables, as a ledger row is on Postgres, so tables with no such row are
  // stale (docs/adr/0010).
  static check(database: DatabaseSync): void {
    transaction(
      database,
      () => {
        const installed = Contractor.#installed(database);
        if (installed?.isAfter(Release.current)) return;
        queueSchema.check(database);
        if (installed === undefined)
          throw new SchemaDriftError([
            { name: 'pgboss_version', kind: 'table', drift: 'stale' },
          ]);
      },
      { mode: 'deferred' },
    );
  }

  // The file records a later release, or this release and fits the
  // declaration. The two reads share one snapshot. The locked transaction
  // reads both again, so a program that changes the file after this read
  // cannot make install() act on it.
  static #settled(database: DatabaseSync): boolean {
    return transaction(
      database,
      () => {
        const installed = Contractor.#installed(database);
        if (installed === undefined) return false;
        if (installed.isAfter(Release.current)) return true;
        return (
          installed.version === Release.current.version &&
          queueSchema.drift(database).drift === 'fits'
        );
      },
      { mode: 'deferred' },
    );
  }

  // The release that the file records. A file that a release before the
  // version column made records none, and so does a file with no row. Under
  // the write lock, the table cannot change before the apply.
  static #installed(database: DatabaseSync): Release | undefined {
    const recorded = database
      .prepare(
        `SELECT 1 FROM pragma_table_info('pgboss_version') WHERE name = 'version'`,
      )
      .get();
    if (recorded === undefined) return undefined;
    const row = database.prepare('SELECT version FROM pgboss_version').get();
    return typeof row?.version === 'string'
      ? new Release(row.version)
      : undefined;
  }
}
