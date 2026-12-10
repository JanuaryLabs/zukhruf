import type postgres from 'postgres';

import { untilAborted } from '@zukhruf/async';

import {
  joinedSignal,
  refuseInnerIsolationLevel,
} from './inner-transaction.ts';
import { mapDriverError } from './postgres-error.ts';
import type {
  PostgresIsolationLevel,
  PostgresParameter,
  PostgresQueryable,
  PostgresRow,
} from './postgres-queryable.ts';

/**
 * The port over a postgres.js `Sql` of the host (ADR 0012). A query runs on
 * the pool of `sql`, and a transaction runs in `sql.begin`, on one connection.
 */
export class PostgresJsQueryable implements PostgresQueryable {
  readonly #sql: postgres.Sql;

  constructor(sql: postgres.Sql) {
    this.#sql = sql;
  }

  query(
    sql: string,
    parameters: readonly PostgresParameter[],
    options?: { readonly signal?: AbortSignal },
  ): Promise<readonly PostgresRow[]> {
    return send(this.#sql, sql, parameters, options?.signal);
  }

  /**
   * Commits when the work resolves, and rolls back when it throws. An abort
   * rejects at once with the reason: postgres.js withdraws a wait for a
   * connection (`Leasing.signal`), and a transaction that began rolls back.
   */
  async transaction(
    work: (transaction: PostgresQueryable) => Promise<void>,
    options?: {
      readonly signal?: AbortSignal;
      readonly isolationLevel?: PostgresIsolationLevel;
    },
  ): Promise<void> {
    const signal = options?.signal;
    const body = async (transaction: postgres.TransactionSql) => {
      signal?.throwIfAborted();
      await untilAborted(
        work(new PostgresJsTransaction(transaction, signal)),
        signal,
      );
    };
    const level = options?.isolationLevel;
    const begun =
      level === undefined
        ? this.#sql.begin(body)
        : this.#sql.begin(`isolation level ${level}`, body);
    try {
      await untilAborted(begun.signal(signal), signal);
    } catch (error) {
      throw mapDriverError(error);
    }
  }
}

/** The work's view of a postgres.js transaction: each call runs on its connection, and an inner transaction joins it. */
class PostgresJsTransaction implements PostgresQueryable {
  readonly #transaction: postgres.TransactionSql;
  readonly #signal: AbortSignal | undefined;

  constructor(
    transaction: postgres.TransactionSql,
    signal: AbortSignal | undefined,
  ) {
    this.#transaction = transaction;
    this.#signal = signal;
  }

  query(
    sql: string,
    parameters: readonly PostgresParameter[],
    options?: { readonly signal?: AbortSignal },
  ): Promise<readonly PostgresRow[]> {
    return send(
      this.#transaction,
      sql,
      parameters,
      joinedSignal(this.#signal, options?.signal),
    );
  }

  /** Joins this transaction: no savepoint, as on SQL Server (ADR 0013). */
  async transaction(
    work: (transaction: PostgresQueryable) => Promise<void>,
    options?: {
      readonly signal?: AbortSignal;
      readonly isolationLevel?: PostgresIsolationLevel;
    },
  ): Promise<void> {
    refuseInnerIsolationLevel(options?.isolationLevel);
    const signal = joinedSignal(this.#signal, options?.signal);
    await untilAborted(
      work(new PostgresJsTransaction(this.#transaction, signal)),
      signal,
    );
  }
}

/**
 * Sends one statement with its positional parameters. postgres.js's
 * `.signal()` cancels it on the server when the signal aborts (a cancel
 * request on a connection of its own, postgres/src/query.js:131-143), and the
 * call rejects at once with the reason.
 */
async function send(
  sql: postgres.ISql,
  text: string,
  parameters: readonly PostgresParameter[],
  signal: AbortSignal | undefined,
): Promise<readonly PostgresRow[]> {
  try {
    return await untilAborted(
      sql.unsafe(text, [...parameters]).signal(signal),
      signal,
    );
  } catch (error) {
    throw mapDriverError(error);
  }
}
