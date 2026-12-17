import type { DatabaseSync } from 'node:sqlite';

import type { Rows } from '@zukhruf/schema-drift';
import { SqliteDeclaration } from '@zukhruf/schema-drift/sqlite';

import { DeclarationNames, type Declared } from '../declaration-names.ts';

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
  #session: Session;

  constructor(
    connection: DatabaseSync,
    options?: { readonly migrate?: boolean },
  ) {
    this.connection = connection;
    this.#session = new RootSession(
      new Shared(connection, options?.migrate ?? true),
    );
  }

  /**
   * Runs work in a transaction, synchronously, as node:sqlite is: commits when
   * work returns and gives back its value, rolls back when it throws and
   * rethrows. Work gets a database bound to the transaction, which shares the
   * provisions of this one. A transaction of a bound database joins it, as on
   * Postgres and SQL Server (sql ADR 0013). A work that returns a promise is
   * refused with a TypeError and rolled back: its awaits would let other
   * statements of the connection run inside the transaction.
   */
  transaction<T>(
    work: (
      transaction: SqliteDatabase,
    ) => T extends PromiseLike<unknown> ? never : T,
  ): T {
    return this.#session.transaction((session) => work(this.#bound(session)));
  }

  /**
   * Makes the declaration fit once for every store of this database: applies
   * it with rows, or only checks it when the database was built with
   * `migrate: false`. A store calls it before its first statement. It is
   * synchronous, as node:sqlite is, so a store's synchronous read provisions
   * first (ADR 0002): a drift throws `SchemaDriftError`, and an aborted signal
   * throws before anything runs.
   */
  provision(
    declaration: {
      readonly name: string;
      readonly statements: readonly string[];
    },
    options: { readonly rows: Rows; readonly signal?: AbortSignal },
  ): void {
    options.signal?.throwIfAborted();
    this.#session.shared.provision(declaration, options.rows);
  }

  #bound(session: Session): SqliteDatabase {
    const bound = new SqliteDatabase(this.connection);
    bound.#session = session;
    return bound;
  }
}

/** The state of one connection, which its root and bound databases share. */
class Shared {
  readonly #connection: DatabaseSync;
  readonly #migrate: boolean;
  readonly #names = new DeclarationNames();
  /** The names whose provision fits; one that threw is not kept. */
  readonly #provisioned = new Set<string>();
  /** The declarations provisioned in the open transaction. */
  readonly #inTransaction = new Set<string>();

  constructor(connection: DatabaseSync, migrate: boolean) {
    this.#connection = connection;
    this.#migrate = migrate;
  }

  /**
   * One connection is one session, so a provision during a transaction makes
   * its objects in that transaction, and its rollback undoes them: the
   * provision is then forgotten, and the next operation runs it again.
   */
  provision(declaration: Declared, rows: Rows): void {
    this.#names.claim(declaration);
    if (this.#provisioned.has(declaration.name)) return;
    const made = new SqliteDeclaration(declaration.statements, {
      name: declaration.name,
    });
    if (this.#migrate) made.apply(this.#connection, { rows });
    else made.check(this.#connection);
    this.#provisioned.add(declaration.name);
    if (this.#connection.isTransaction)
      this.#inTransaction.add(declaration.name);
  }

  begin<T>(enter: (session: Session) => T): T {
    using transaction = new TransactionSession(this);
    this.#connection.exec('BEGIN IMMEDIATE');
    this.#inTransaction.clear();
    try {
      const value = synchronous(enter(transaction));
      this.#connection.exec('COMMIT');
      return value;
    } catch (error) {
      // After some errors SQLite ends the transaction itself, and a ROLLBACK
      // then would replace the original error (sqlite-transaction ADR 0001).
      if (this.#connection.isTransaction) this.#connection.exec('ROLLBACK');
      for (const name of this.#inTransaction) this.#provisioned.delete(name);
      throw error;
    } finally {
      this.#inTransaction.clear();
    }
  }
}

type Session = {
  readonly shared: Shared;
  transaction<T>(enter: (session: Session) => T): T;
};

class RootSession implements Session {
  readonly shared: Shared;

  constructor(shared: Shared) {
    this.shared = shared;
  }

  transaction<T>(enter: (session: Session) => T): T {
    return this.shared.begin(enter);
  }
}

/** The session of one transaction, which ends when the transaction does. */
class TransactionSession implements Session, Disposable {
  readonly shared: Shared;
  readonly #lifetime = new AbortController();

  constructor(shared: Shared) {
    this.shared = shared;
  }

  /** Joins the transaction, as on Postgres and SQL Server (sql ADR 0013). */
  transaction<T>(enter: (session: Session) => T): T {
    if (this.#lifetime.signal.aborted)
      throw new Error(
        'The transaction of this database has ended: run the work in a transaction of the root database.',
      );
    return synchronous(enter(this));
  }

  [Symbol.dispose](): void {
    this.#lifetime.abort();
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
