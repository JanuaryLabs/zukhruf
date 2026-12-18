import type { DatabaseSync } from 'node:sqlite';

import type { Rows } from '@zukhruf/schema-drift';
import { SqliteDeclaration } from '@zukhruf/schema-drift/sqlite';

import { DeclarationNames } from '../declaration-names.ts';
import { SqliteDatabaseTransaction } from './sqlite-database-transaction.ts';

/**
 * A SQLite database: the connection that the host built, the provisions of
 * every store on it, and its transactions. A store runs its statements on
 * `connection`, and calls `provision` before its first one.
 */
export class SqliteDatabase {
  /** The engine, by which a store picks its driver. */
  readonly engine = 'sqlite';
  /** The connection that the host built; a store's driver runs on it. */
  readonly connection: DatabaseSync;
  readonly #migrate: boolean;
  readonly #names = new DeclarationNames();
  /** The names whose provision fits; one that threw is not kept. */
  readonly #provisioned = new Set<string>();
  /** The declarations provisioned in the open transaction. */
  readonly #inTransaction = new Set<string>();

  constructor(
    connection: DatabaseSync,
    options?: { readonly migrate?: boolean },
  ) {
    this.connection = connection;
    this.#migrate = options?.migrate ?? true;
  }

  /**
   * Runs work in a transaction, synchronously, as node:sqlite is: commits when
   * work returns and gives back its value, rolls back when it throws and
   * rethrows. Work gets the database of the transaction, which no store takes
   * (ADR 0004). A work that returns a promise is refused with a TypeError and
   * rolled back: its awaits would let other statements of the connection run
   * inside the transaction.
   */
  transaction<T>(
    work: (
      transaction: SqliteDatabaseTransaction,
    ) => T extends PromiseLike<unknown> ? never : T,
  ): T {
    this.connection.exec('BEGIN IMMEDIATE');
    this.#inTransaction.clear();
    try {
      const value = synchronous(
        work(new SqliteDatabaseTransaction(this.connection)),
      );
      this.connection.exec('COMMIT');
      return value;
    } catch (error) {
      // After some errors SQLite ends the transaction itself, and a ROLLBACK
      // then would replace the original error (sqlite-transaction ADR 0001).
      if (this.connection.isTransaction) this.connection.exec('ROLLBACK');
      for (const name of this.#inTransaction) this.#provisioned.delete(name);
      throw error;
    } finally {
      this.#inTransaction.clear();
    }
  }

  /**
   * Makes the declaration fit once for every store of this database: applies
   * it with rows, or only checks it when the database was built with
   * `migrate: false`. A store calls it before its first statement. It is
   * synchronous, as node:sqlite is, so a store's synchronous read provisions
   * first (ADR 0002): a drift throws `SchemaDriftError`, and an aborted signal
   * throws before anything runs. One connection is one session, so a
   * provision during a transaction makes its objects in that transaction, and
   * its rollback undoes them: the provision is then forgotten, and the next
   * operation runs it again.
   */
  provision(
    declaration: {
      readonly name: string;
      readonly statements: readonly string[];
    },
    options: { readonly rows: Rows; readonly signal?: AbortSignal },
  ): void {
    options.signal?.throwIfAborted();
    this.#names.claim(declaration);
    if (this.#provisioned.has(declaration.name)) return;
    const made = new SqliteDeclaration(declaration.statements, {
      name: declaration.name,
    });
    if (this.#migrate) made.apply(this.connection, { rows: options.rows });
    else made.check(this.connection);
    this.#provisioned.add(declaration.name);
    if (this.connection.isTransaction)
      this.#inTransaction.add(declaration.name);
  }
}

function synchronous<T>(value: T): T {
  if (
    typeof value === 'object' &&
    value !== null &&
    'then' in value &&
    typeof value.then === 'function'
  )
    throw new TypeError(
      'The work of a SQLite transaction runs synchronously, as node:sqlite does: it cannot return a promise.',
    );
  return value;
}
