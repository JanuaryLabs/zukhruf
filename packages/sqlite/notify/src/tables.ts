import type { DatabaseSync } from 'node:sqlite';

import { SchemaDriftError } from '@zukhruf/schema-drift';
import type { Rows } from '@zukhruf/schema-drift';
import { transaction } from '@zukhruf/sqlite-transaction';

import { Release } from './release.ts';
import { notifySchema } from './schema.ts';

// The tables of a file: the host installs them, and the constructor only
// checks them. A file that a later release made stays as it is (docs/adr/
// 0009, 0014). A copy of Contractor of @zukhruf/sqlite-queue (docs/copied-
// from-sqlite-queue.md).
export class Tables {
  // The host's install: a file that records a later release stays as it is,
  // and any other file gets this release's tables and records this release.
  static install(database: DatabaseSync, rows: Rows): void {
    // A WAL reader does not wait for a writer, so a file that needs no change
    // installs next to the write of another program.
    if (Tables.#settled(database)) return;
    // The read of the release must share the write lock with the apply.
    transaction(
      database,
      () => {
        const installed = Tables.#installed(database);
        if (installed?.isAfter(Release.current)) return;
        // eslint-disable-next-line island/no-runtime-ddl -- install is the host's entry point, and the constructor only checks (notify ADR 0014)
        notifySchema.apply(database, { rows });
        database
          .prepare(
            `INSERT INTO zukhruf_notify_version (singleton, version) VALUES (1, ?)
            ON CONFLICT (singleton) DO UPDATE SET version = excluded.version`,
          )
          .run(Release.current.version);
      },
      { mode: 'immediate' },
    );
  }

  // The constructor's check, in one snapshot with no lock. A file that
  // records a later release is accepted as it is: an older release reads a
  // newer file. Any other file must fit this release's declaration and record
  // a release: the row of zukhruf_notify_version is the record that install
  // made the tables, so tables with no such row are stale (docs/adr/0014).
  static check(database: DatabaseSync): void {
    transaction(
      database,
      () => {
        const installed = Tables.#installed(database);
        if (installed?.isAfter(Release.current)) return;
        notifySchema.check(database);
        if (installed === undefined)
          throw new SchemaDriftError([
            { name: 'zukhruf_notify_version', kind: 'table', drift: 'stale' },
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
        const installed = Tables.#installed(database);
        if (installed === undefined) return false;
        if (installed.isAfter(Release.current)) return true;
        return (
          installed.version === Release.current.version &&
          notifySchema.drift(database).drift === 'fits'
        );
      },
      { mode: 'deferred' },
    );
  }

  // The release that the file records. A new file, a file that a release
  // before the version record made, and a file with no row record none.
  static #installed(database: DatabaseSync): Release | undefined {
    const recorded = database
      .prepare(
        `SELECT 1 FROM pragma_table_info('zukhruf_notify_version') WHERE name = 'version'`,
      )
      .get();
    if (recorded === undefined) return undefined;
    const row = database
      .prepare('SELECT version FROM zukhruf_notify_version')
      .get();
    return typeof row?.version === 'string'
      ? new Release(row.version)
      : undefined;
  }
}
