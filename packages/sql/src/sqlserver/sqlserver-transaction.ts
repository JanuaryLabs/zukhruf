import mssql from 'mssql';

import { Lock, untilAborted } from '@zukhruf/async';

import {
  SqlServerConnectionClosedError,
  SqlServerError,
  mapDriverError,
} from './sqlserver-error.ts';
import type {
  SqlServerIsolationLevel,
  SqlServerParameters,
  SqlServerQueryable,
  SqlServerRow,
} from './sqlserver-queryable.ts';
import { send } from './sqlserver-statement.ts';

const ISOLATION_LEVELS: Readonly<
  Record<SqlServerIsolationLevel, mssql.IIsolationLevel>
> = {
  'read uncommitted': mssql.ISOLATION_LEVEL.READ_UNCOMMITTED,
  'read committed': mssql.ISOLATION_LEVEL.READ_COMMITTED,
  'repeatable read': mssql.ISOLATION_LEVEL.REPEATABLE_READ,
  snapshot: mssql.ISOLATION_LEVEL.SNAPSHOT,
  serializable: mssql.ISOLATION_LEVEL.SERIALIZABLE,
};

/**
 * Open: the transaction runs. Rolled back by the server: XACT_ABORT rolled it
 * back, and the statement that doomed it has not failed yet. Doomed: that
 * statement failed, and every later call rejects with its error.
 */
type Phase =
  | { readonly name: 'open' }
  | { readonly name: 'rolled back by the server' }
  | { readonly name: 'doomed'; readonly by: unknown };

const OPEN: Phase = { name: 'open' };
const ROLLED_BACK_BY_SERVER: Phase = { name: 'rolled back by the server' };

/**
 * One mssql Transaction, shared by a `transaction()` call and each inner call
 * that joins it. Its requests, its commit and its rollback run one at a time,
 * in call order: mssql rejects a second request while one runs (EREQINPROG,
 * mssql/lib/base/transaction.js:72-73).
 */
export class OpenTransaction {
  readonly #transaction: mssql.Transaction;
  readonly #line = new Lock();
  #phase: Phase = OPEN;

  constructor(pool: mssql.ConnectionPool) {
    this.#transaction = new mssql.Transaction(pool);
    // mssql emits rollback(true) when XACT_ABORT rolled the transaction back
    // on the server, while the statement that doomed it still runs (mssql
    // README, Transaction events; lib/tedious/transaction.js:15-29).
    this.#transaction.on('rollback', (aborted: boolean) => {
      if (aborted) this.#phase = ROLLED_BACK_BY_SERVER;
    });
  }

  /**
   * Begins the transaction. An abort rejects at once, also while mssql waits
   * for a connection; the begin then lands later, and is rolled back.
   */
  async begin(
    level: SqlServerIsolationLevel | undefined,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    const begun = this.#transaction
      .begin(level === undefined ? undefined : ISOLATION_LEVELS[level])
      .catch((error: unknown) => {
        throw mapDriverError(error);
      });
    try {
      await untilAborted(begun, signal);
    } catch (error) {
      if (error === signal?.reason)
        // The caller already has the abort, so a failure of the late begin
        // or of its rollback reaches nobody; mssql gives the connection back
        // either way. Any other error propagates.
        begun
          .then(() => this.rollback())
          .catch((failure: unknown) => {
            if (
              failure instanceof SqlServerError ||
              failure instanceof SqlServerConnectionClosedError ||
              failure instanceof mssql.MSSQLError
            )
              return;
            throw failure;
          });
      throw error;
    }
  }

  query(
    sql: string,
    parameters: SqlServerParameters,
    signal: AbortSignal | undefined,
  ): Promise<readonly SqlServerRow[]> {
    // The line holds until mssql ends the request, also after an abort
    // rejected the caller, so the next call never meets EREQINPROG.
    return untilAborted(
      this.#line.run(
        async () => {
          if (this.#phase.name === 'doomed') throw this.#phase.by;
          try {
            return await send(
              this.#transaction.request(),
              sql,
              parameters,
              signal,
            );
          } catch (error) {
            if (this.#phase.name === 'rolled back by the server')
              this.#phase = { name: 'doomed', by: error };
            throw error;
          }
        },
        { signal },
      ),
      signal,
    );
  }

  /** Commits after the calls in the line. A transaction that the server rolled back rejects with the error that doomed it. */
  commit(): Promise<void> {
    return this.#line.run(
      async () => {
        if (this.#phase.name === 'doomed') throw this.#phase.by;
        try {
          await this.#transaction.commit();
        } catch (error) {
          throw mapDriverError(error);
        }
      },
      { signal: undefined },
    );
  }

  /**
   * Rolls back after the calls in the line, unless the server already did:
   * no second rollback after XACT_ABORT. When the server ended the session,
   * it ended the transaction with it.
   */
  rollback(): Promise<void> {
    return this.#line.run(
      async () => {
        if (this.#phase.name !== 'open') return;
        try {
          await this.#transaction.rollback();
        } catch (error) {
          const failure = mapDriverError(error);
          if (failure instanceof SqlServerConnectionClosedError) return;
          throw failure;
        }
      },
      { signal: undefined },
    );
  }
}

/** The work's view of an open transaction. A host never makes one: `transaction()` gives it. */
export class SqlServerTransaction implements SqlServerQueryable {
  readonly #open: OpenTransaction;
  readonly #signal: AbortSignal | undefined;

  constructor(open: OpenTransaction, signal: AbortSignal | undefined) {
    this.#open = open;
    this.#signal = signal;
  }

  query(
    sql: string,
    parameters: SqlServerParameters,
    options?: { readonly signal?: AbortSignal },
  ): Promise<readonly SqlServerRow[]> {
    return this.#open.query(sql, parameters, this.#joined(options?.signal));
  }

  /**
   * Joins this transaction: no savepoint (ADR 0013). The inner work takes the
   * outer signal and its own. A running transaction cannot change its
   * isolation level, so an inner `isolationLevel` is a TypeError.
   */
  async transaction(
    work: (transaction: SqlServerTransaction) => Promise<void>,
    options?: {
      readonly signal?: AbortSignal;
      readonly isolationLevel?: SqlServerIsolationLevel;
    },
  ): Promise<void> {
    if (options?.isolationLevel !== undefined)
      throw new TypeError(
        `A transaction that runs cannot change its isolation level, and an inner transaction joins the outer one; it got '${options.isolationLevel}'.`,
      );
    const signal = this.#joined(options?.signal);
    await untilAborted(
      work(new SqlServerTransaction(this.#open, signal)),
      signal,
    );
  }

  #joined(signal: AbortSignal | undefined): AbortSignal | undefined {
    if (signal === undefined) return this.#signal;
    if (this.#signal === undefined) return signal;
    return AbortSignal.any([this.#signal, signal]);
  }
}
