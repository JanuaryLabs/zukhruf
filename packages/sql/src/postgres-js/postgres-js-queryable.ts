import type postgres from 'postgres';

import { untilAborted } from '@zukhruf/async';

import {
  joinedSignal,
  refuseInnerIsolationLevel,
} from '../postgres/inner-transaction.ts';
import {
  PostgresConnectionClosedError,
  PostgresError,
  mapDriverError,
} from '../postgres/postgres-error.ts';
import type {
  PostgresConnection,
  PostgresDataSource,
  PostgresIsolationLevel,
  PostgresParameter,
  PostgresQueryable,
  PostgresRow,
} from '../postgres/postgres-queryable.ts';

/**
 * The port over a postgres.js `Sql` of the host (ADR 0012): a query runs on
 * any connection of the pool, and a transaction runs in `sql.begin`, on one
 * connection. `reserve` lends one connection of the pool until its borrower
 * releases or destroys it (ADR 0019).
 */
export class PostgresJsQueryable implements PostgresDataSource {
  readonly #sql: postgres.Sql;

  constructor(sql: postgres.Sql) {
    this.#sql = sql;
  }

  query(
    sql: string,
    parameters: readonly PostgresParameter[],
    options?: { readonly signal?: AbortSignal },
  ): Promise<readonly PostgresRow[]> {
    const signal = options?.signal;
    return untilAborted(run(this.#sql, sql, parameters, signal), signal);
  }

  /**
   * Commits when the work resolves and gives the work's value, and rolls back
   * when it throws. An abort rejects with the reason at once, since
   * postgres.js withdraws a wait for a connection (`Leasing.signal`) and rolls
   * back a transaction that began.
   */
  transaction<T>(
    work: (transaction: PostgresQueryable) => Promise<T>,
    options?: {
      readonly signal?: AbortSignal;
      readonly isolationLevel?: PostgresIsolationLevel;
    },
  ): Promise<T> {
    return inPool(this.#sql, work, options?.signal, options?.isolationLevel);
  }

  /**
   * Leases a connection with `sql.reserve()`. An abort while it waits
   * withdraws the lease (`Leasing.signal`) and rejects with the reason; a
   * lease that postgres.js granted before the withdrawal goes back.
   */
  async reserve(options?: {
    readonly signal?: AbortSignal;
  }): Promise<PostgresConnection> {
    const signal = options?.signal;
    signal?.throwIfAborted();
    const reserving = this.#sql.reserve().signal(signal);
    try {
      return new PostgresJsConnection(await untilAborted(reserving, signal));
    } catch (error) {
      if (error === signal?.reason)
        // The caller already has the abort. A withdrawn lease rejects with
        // 57014 (postgres/src/pool.js:769-771), which reaches nobody.
        reserving.then((late) => late.release(), lateReserveFailed);
      throw mapDriverError(error);
    }
  }
}

/** The failure of a lease whose call an abort already rejected. */
function lateReserveFailed(): void {}

/**
 * The port over one connection that the host reserved with `sql.reserve()`,
 * and releases itself (ADR 0014): every call and every transaction runs on
 * that connection, so each sees its session: its TEMP tables, its settings
 * and its session locks. It lends no connection (ADR 0019).
 */
export class PostgresJsReservedQueryable implements PostgresQueryable {
  readonly #sql: postgres.ReservedSql;

  constructor(sql: postgres.ReservedSql) {
    this.#sql = sql;
  }

  query(
    sql: string,
    parameters: readonly PostgresParameter[],
    options?: { readonly signal?: AbortSignal },
  ): Promise<readonly PostgresRow[]> {
    const signal = options?.signal;
    return untilAborted(run(this.#sql, sql, parameters, signal), signal);
  }

  /**
   * Commits when the work resolves and gives the work's value, and rolls back
   * when it throws. An abort rejects with the reason once the ROLLBACK ended,
   * so that the next call on the connection runs outside the transaction.
   */
  transaction<T>(
    work: (transaction: PostgresQueryable) => Promise<T>,
    options?: {
      readonly signal?: AbortSignal;
      readonly isolationLevel?: PostgresIsolationLevel;
    },
  ): Promise<T> {
    return onReserved(
      this.#sql,
      work,
      options?.signal,
      options?.isolationLevel,
    );
  }
}

/**
 * One connection that `PostgresJsQueryable.reserve` leased, lent to one
 * caller (ADR 0019). Its calls run as those of `PostgresJsReservedQueryable`.
 * postgres.js 4.3.0 gives no event when one leased connection closes, so
 * `ended` aborts at the first call that finds it closed.
 *
 * Copy ledger: the lent, ended and busy states mirror
 * `NodePostgresConnection` of src/pg/node-postgres-queryable.ts, which learns
 * of the end from pg's events and destroys through pg-pool. Mirror each fix of
 * the states in both classes until a third connection extracts them.
 */
class PostgresJsConnection implements PostgresConnection {
  readonly #sql: postgres.ReservedSql;
  readonly #ended = new AbortController();
  readonly #returned = new AbortController();
  /** Aborts when a call found the connection closed, or the borrower gave it up. */
  readonly #lent: AbortSignal;
  /** The calls and the transactions that have not ended. */
  #running = 0;

  constructor(sql: postgres.ReservedSql) {
    this.#sql = sql;
    this.#lent = AbortSignal.any([this.#ended.signal, this.#returned.signal]);
  }

  get ended(): AbortSignal {
    return this.#ended.signal;
  }

  query(
    sql: string,
    parameters: readonly PostgresParameter[],
    options?: { readonly signal?: AbortSignal },
  ): Promise<readonly PostgresRow[]> {
    const signal = options?.signal;
    return this.#call(
      () => run(this.#sql, sql, parameters, this.#cancelled(signal)),
      signal,
    );
  }

  /**
   * Commits when the work resolves and gives the work's value, and rolls back
   * when it throws or the signal aborts, as `PostgresJsReservedQueryable` does.
   */
  transaction<T>(
    work: (transaction: PostgresQueryable) => Promise<T>,
    options?: {
      readonly signal?: AbortSignal;
      readonly isolationLevel?: PostgresIsolationLevel;
    },
  ): Promise<T> {
    const signal = options?.signal;
    return this.#call(
      () =>
        onReserved(
          this.#sql,
          work,
          this.#cancelled(signal),
          options?.isolationLevel,
        ),
      signal,
    );
  }

  /** The signal of a statement: the caller's, and the borrower's `destroy()`, which cancels it on the server. */
  #cancelled(signal: AbortSignal | undefined): AbortSignal | undefined {
    return joinedSignal(signal, this.#returned.signal);
  }

  async #call<T>(
    start: () => Promise<T>,
    signal: AbortSignal | undefined,
  ): Promise<T> {
    this.#lent.throwIfAborted();
    this.#running += 1;
    const running = start();
    const end = () => {
      this.#running -= 1;
    };
    running.then(end, end);
    try {
      return await untilAborted(running, joinedSignal(signal, this.#lent));
    } catch (error) {
      if (
        error instanceof PostgresConnectionClosedError &&
        !this.#returned.signal.aborted
      )
        this.#ended.abort(error);
      throw error;
    }
  }

  release(): void {
    if (this.#returned.signal.aborted) return;
    // postgres.js gives back a connection whose statement ends while it is
    // released (postgres/src/pool.js:635-642), with what the statement took.
    if (this.#running > 0) {
      this.destroy();
      return;
    }
    this.#returned.abort(
      new PostgresConnectionClosedError(
        'The borrower released the connection.',
        undefined,
      ),
    );
    this.#sql.release();
  }

  /**
   * postgres.js 4.3.0 has no destroy of a connection: the abort of the running
   * calls cancels each on the server, and the backend then ends itself.
   */
  destroy(): void {
    if (this.#returned.signal.aborted) return;
    this.#returned.abort(
      new PostgresConnectionClosedError(
        'The borrower destroyed the connection.',
        undefined,
      ),
    );
    void terminate(this.#sql).then(() => this.#sql.release());
  }

  async [Symbol.asyncDispose](): Promise<void> {
    this.release();
  }
}

/**
 * Ends the backend of a leased connection with
 * `pg_terminate_backend(pg_backend_pid())`, which a role may call on its own
 * backend (ADR 0019). A cancel of an aborted call that reaches the server
 * after that call ended cancels this statement instead, with 57014, so it
 * runs again. Any other outcome is the end of the backend: the statement
 * fails with 57P01, or the connection closes under it.
 */
async function terminate(sql: postgres.ReservedSql): Promise<void> {
  for (;;) {
    try {
      await sql.unsafe('SELECT pg_terminate_backend(pg_backend_pid())');
      return;
    } catch (error) {
      if (!cancelled(error)) return;
    }
  }
}

/** postgres.js's error of a statement that a cancel stopped. */
function cancelled(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === '57014'
  );
}

/**
 * A transaction in `sql.begin`, on a connection that postgres.js leases from
 * the pool for it. The body boxes the work's value: `sql.begin` awaits each
 * item of an array that its body gives (`UnwrapPromiseArray`), and the port
 * gives the value as the work gave it.
 */
async function inPool<T>(
  sql: postgres.Sql,
  work: (transaction: PostgresQueryable) => Promise<T>,
  signal: AbortSignal | undefined,
  level: PostgresIsolationLevel | undefined,
): Promise<T> {
  const body = async (transaction: postgres.TransactionSql) => {
    signal?.throwIfAborted();
    const value = await untilAborted(
      work(new PostgresJsTransaction(transaction, signal)),
      signal,
    );
    return { value };
  };
  const begun =
    level === undefined
      ? sql.begin(body)
      : sql.begin(`isolation level ${level}`, body);
  try {
    const { value } = await untilAborted(begun.signal(signal), signal);
    return value;
  } catch (error) {
    throw mapDriverError(error);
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

  /**
   * A signal that already aborted rejects with its reason and sends nothing:
   * postgres.js would cancel the statement, and its 57014 would fail the
   * transaction after the call rejected.
   */
  async query(
    sql: string,
    parameters: readonly PostgresParameter[],
    options?: { readonly signal?: AbortSignal },
  ): Promise<readonly PostgresRow[]> {
    const signal = joinedSignal(this.#signal, options?.signal);
    signal?.throwIfAborted();
    return untilAborted(
      run(this.#transaction, sql, parameters, signal),
      signal,
    );
  }

  /** Joins this transaction: no savepoint, as on SQL Server (ADR 0013). */
  async transaction<T>(
    work: (transaction: PostgresQueryable) => Promise<T>,
    options?: {
      readonly signal?: AbortSignal;
      readonly isolationLevel?: PostgresIsolationLevel;
    },
  ): Promise<T> {
    refuseInnerIsolationLevel(options?.isolationLevel);
    const signal = joinedSignal(this.#signal, options?.signal);
    return untilAborted(
      work(new PostgresJsTransaction(this.#transaction, signal)),
      signal,
    );
  }
}

/**
 * One transaction on a reserved connection, with the round trips of elt's
 * PostgresLoad (ADR 0014). BEGIN goes out with the first statement of the
 * work, as Npgsql prepends it to the next command (`NpgsqlTransaction.Init`).
 * postgres.js sends each statement without waiting for the one before it, so
 * COMMIT goes out right after the statements that the work left unawaited.
 * Postgres runs them in the order sent; once one failed, each later one fails
 * with 25P02 and COMMIT ends in ROLLBACK, so the transaction rejects with the
 * first failure in that order.
 */
async function onReserved<T>(
  sql: postgres.ReservedSql,
  work: (transaction: PostgresQueryable) => Promise<T>,
  signal: AbortSignal | undefined,
  level: PostgresIsolationLevel | undefined,
): Promise<T> {
  signal?.throwIfAborted();
  // The outcome of each statement of this transaction, BEGIN first, in the
  // order sent.
  const sent: Promise<unknown>[] = [];
  const begin = () => {
    if (sent.length === 0)
      keep(
        sent,
        run(
          sql,
          level === undefined ? 'BEGIN' : `BEGIN ISOLATION LEVEL ${level}`,
          [],
          undefined,
        ),
      );
  };
  const send: Send = (text, parameters, statementSignal) => {
    begin();
    const outcome = run(sql, text, parameters, statementSignal);
    keep(sent, outcome);
    return outcome;
  };
  let value: T;
  try {
    value = await untilAborted(
      work(new ReservedTransactionView(send, signal)),
      signal,
    );
  } catch (error) {
    if (sent.length > 0) await run(sql, 'ROLLBACK', [], undefined);
    const outcomes = await Promise.allSettled(sent);
    const first = outcomes.find(rejected);
    if (
      first !== undefined &&
      outcomes.some((o) => rejected(o) && o.reason === error)
    )
      throw first.reason;
    throw error;
  }
  begin();
  const ending = sql.unsafe('COMMIT').then(
    ({ command }) => command,
    (error: unknown) => {
      throw mapDriverError(error);
    },
  );
  const [outcomes, command] = await Promise.all([
    Promise.allSettled(sent),
    ending,
  ]);
  const first = outcomes.find(rejected);
  if (first !== undefined) throw first.reason;
  if (command !== 'COMMIT')
    throw new PostgresError(
      '25P02',
      `Postgres ended the transaction in ${command}, not COMMIT: a statement on its connection failed.`,
      undefined,
    );
  return value;
}

/** Sends a statement of a transaction on a reserved connection, after its BEGIN. */
type Send = (
  sql: string,
  parameters: readonly PostgresParameter[],
  signal: AbortSignal | undefined,
) => Promise<readonly PostgresRow[]>;

/**
 * Keeps a statement's outcome for the end of its transaction, which rejects
 * with its failure: a statement whose call the work left unawaited rejects
 * nobody else.
 */
function keep(sent: Promise<unknown>[], outcome: Promise<unknown>): void {
  sent.push(outcome);
  outcome.catch(reported);
}

function rejected(
  outcome: PromiseSettledResult<unknown>,
): outcome is PromiseRejectedResult {
  return outcome.status === 'rejected';
}

/** The work's view of a transaction on a reserved connection: an inner transaction joins it. */
class ReservedTransactionView implements PostgresQueryable {
  readonly #send: Send;
  readonly #signal: AbortSignal | undefined;

  constructor(send: Send, signal: AbortSignal | undefined) {
    this.#send = send;
    this.#signal = signal;
  }

  query(
    sql: string,
    parameters: readonly PostgresParameter[],
    options?: { readonly signal?: AbortSignal },
  ): Promise<readonly PostgresRow[]> {
    const call = this.#call(
      sql,
      parameters,
      joinedSignal(this.#signal, options?.signal),
    );
    call.catch(reported);
    return call;
  }

  /**
   * A signal that already aborted rejects with its reason and sends nothing,
   * not even BEGIN: a statement sent on it would be kept, and its 57014 would
   * fail the transaction after the call rejected.
   */
  async #call(
    sql: string,
    parameters: readonly PostgresParameter[],
    signal: AbortSignal | undefined,
  ): Promise<readonly PostgresRow[]> {
    signal?.throwIfAborted();
    return untilAborted(this.#send(sql, parameters, signal), signal);
  }

  /** Joins this transaction: no savepoint, as on SQL Server (ADR 0013). */
  async transaction<T>(
    work: (transaction: PostgresQueryable) => Promise<T>,
    options?: {
      readonly signal?: AbortSignal;
      readonly isolationLevel?: PostgresIsolationLevel;
    },
  ): Promise<T> {
    refuseInnerIsolationLevel(options?.isolationLevel);
    const signal = joinedSignal(this.#signal, options?.signal);
    return untilAborted(
      work(new ReservedTransactionView(this.#send, signal)),
      signal,
    );
  }
}

/** A failure of a statement of a transaction on a reserved connection: the transaction rejects with it. */
function reported(): void {}

/**
 * Sends one statement with its positional parameters, and gives the driver's
 * outcome with its error mapped. A statement with parameters runs as a named
 * prepared statement (`prepare: true`), so a later run of the same text on
 * the connection sends no Parse. postgres.js closes the oldest of more than
 * 1000 on a connection (`postgres/src/connection.js:14`, `register`), and a
 * host's `prepare: false` keeps every statement unnamed (`pool.js:105`). A
 * statement without parameters goes in the simple protocol, which prepares
 * nothing. postgres.js's `.signal()` cancels the statement on the server when
 * the signal aborts (a cancel request on a connection of its own,
 * `postgres/src/query.js:131-143`).
 */
function run(
  sql: postgres.ISql,
  text: string,
  parameters: readonly PostgresParameter[],
  signal: AbortSignal | undefined,
): Promise<readonly PostgresRow[]> {
  return sql
    .unsafe(text, [...parameters], { prepare: true })
    .signal(signal)
    .catch((error: unknown) => {
      throw mapDriverError(error);
    });
}
