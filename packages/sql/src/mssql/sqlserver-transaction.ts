import type mssql from 'mssql';

import { Lock, untilAborted } from '@zukhruf/async';

import {
  SqlServerConnectionClosedError,
  SqlServerError,
  SqlServerTransactionAlreadyClosedError,
  mapDriverError,
} from '../sqlserver/sqlserver-error.ts';
import type {
  SqlServerIsolationLevel,
  SqlServerParameters,
  SqlServerRow,
  SqlServerTransaction,
} from '../sqlserver/sqlserver-queryable.ts';
import type { MssqlModule } from './mssql-module.ts';
import { send, stream } from './sqlserver-statement.ts';

/** mssql's level of each isolation level, read from the module that the data source loaded. */
function isolationLevels({
  ISOLATION_LEVEL,
}: MssqlModule): Readonly<
  Record<SqlServerIsolationLevel, mssql.IIsolationLevel>
> {
  return {
    'read uncommitted': ISOLATION_LEVEL.READ_UNCOMMITTED,
    'read committed': ISOLATION_LEVEL.READ_COMMITTED,
    'repeatable read': ISOLATION_LEVEL.REPEATABLE_READ,
    snapshot: ISOLATION_LEVEL.SNAPSHOT,
    serializable: ISOLATION_LEVEL.SERIALIZABLE,
  };
}

/**
 * What the server did with the transaction. Open: it runs. Rolled back by the
 * server: XACT_ABORT or a ROLLBACK that the work sent rolled it back, and the
 * statement that did it has not failed yet; it never fails when it also began a
 * transaction. Doomed: that statement failed, and every later call of the work
 * rejects with its error.
 */
type Phase =
  | { readonly name: 'open' }
  | { readonly name: 'rolled back by the server' }
  | { readonly name: 'doomed'; readonly by: unknown };

const OPEN: Phase = { name: 'open' };
const ROLLED_BACK_BY_SERVER: Phase = { name: 'rolled back by the server' };

/**
 * Idle: a call takes its place in the line. Streaming: a stream of the
 * transaction is open, and its reader has not left its loop.
 */
type Reader = { readonly name: 'idle' } | { readonly name: 'streaming' };

const IDLE: Reader = { name: 'idle' };
const STREAMING: Reader = { name: 'streaming' };

/**
 * The package's error of a begin, a commit or a rollback that failed. mssql
 * wraps tedious's error in a TransactionError that drops the server's number
 * (mssql/lib/tedious/transaction.js:130, :152) and keeps that error as its
 * originalError.
 */
function mapTransactionError(driver: MssqlModule, error: unknown): unknown {
  return mapDriverError(
    error instanceof driver.TransactionError
      ? (error.originalError ?? error)
      : error,
  );
}

/** The failure of a call that the transaction reports, when nobody reads the call. */
function reported(): void {}

/**
 * The promise of a statement, which knows whether the work reads its outcome:
 * an `await`, a `catch` and a `Promise.all` each call `then`.
 *
 * Copy ledger: copied from `StatementCall` of ../postgres/open-transaction.ts.
 * Mirror each fix in both classes until a third engine extracts them.
 */
class StatementCall extends Promise<readonly SqlServerRow[]> {
  readonly reading = { read: false };

  override then<Fulfilled = readonly SqlServerRow[], Rejected = never>(
    onFulfilled?:
      | ((rows: readonly SqlServerRow[]) => Fulfilled | PromiseLike<Fulfilled>)
      | null,
    onRejected?: ((error: unknown) => Rejected | PromiseLike<Rejected>) | null,
  ): Promise<Fulfilled | Rejected> {
    this.reading.read = true;
    return super.then(onFulfilled, onRejected);
  }

  /** Calls `done` when the statement succeeds. Leaves the report of an unread failure to the transaction, so that it is no unhandled rejection. */
  succeeded(done: () => void): void {
    void super.then(done, reported);
  }

  /** Waits for the outcome, and rejects with a failure that nobody read. */
  async rejectUnread(): Promise<void> {
    try {
      await super.then();
    } catch (error) {
      if (!this.reading.read) throw error;
    }
  }
}

/**
 * The error that dooms a transaction that the server rolled back under a
 * stream: the first failure of the statement, or, when the statement was
 * cancelled, a TypeError that says so. Under XACT_ABORT ON the attention of a
 * cancel rolls the transaction back too.
 */
function doom(driver: MssqlModule, failures: readonly unknown[]): unknown {
  const failure = failures.find(
    (error) =>
      !(error instanceof driver.RequestError && error.code === 'ECANCEL'),
  );
  if (failure !== undefined) return mapDriverError(failure);
  return new TypeError(
    'The server rolled the transaction back: a reader that leaves a stream of a transaction before its end, or an abort, cancels the statement, and under XACT_ABORT ON the cancel rolls back the transaction.',
  );
}

/**
 * One mssql Transaction, shared by a `transaction()` call and each inner call
 * that joins it. Its requests, its commit and its rollback run one at a time,
 * in call order: mssql rejects a second request while one runs (EREQINPROG,
 * mssql/lib/base/transaction.js:72-73). It knows when the transaction is over
 * (ADR 0021).
 */
export class OpenTransaction {
  readonly #driver: MssqlModule;
  readonly #transaction: mssql.Transaction;
  readonly #line = new Lock();
  #phase: Phase = OPEN;
  /** The work of the transaction, which ends apart from what the server did. `aborted` is its end by the signal of the transaction, which rejects with its reason. */
  #work: 'running' | 'ended' | 'aborted' = 'running';
  #reader: Reader = IDLE;
  /** One check for each statement that has not succeeded, in call order: it waits for the outcome, and rejects with a failure that nobody read. */
  readonly #unfinished = new Set<() => Promise<void>>();

  constructor(driver: MssqlModule, pool: mssql.ConnectionPool) {
    this.#driver = driver;
    this.#transaction = new driver.Transaction(pool);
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
      .begin(
        level === undefined ? undefined : isolationLevels(this.#driver)[level],
      )
      .catch((error: unknown) => {
        throw mapTransactionError(this.#driver, error);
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
              failure instanceof this.#driver.MSSQLError
            )
              return;
            throw failure;
          });
      throw error;
    }
  }

  /**
   * Runs the work of the transaction, which is over when the work settles or
   * the signal aborts, so before the commit or the rollback goes out. A work
   * that resolves still rejects with the failure of a statement that it did
   * not read, and an abort can still come while it waits for one.
   */
  async run<T>(
    work: (transaction: MssqlTransaction) => Promise<T>,
    signal: AbortSignal | undefined,
  ): Promise<T> {
    try {
      const value = await this.join(work, signal);
      this.#work = 'ended';
      for (const rejectUnread of this.#unfinished) await rejectUnread();
      return value;
    } catch (error) {
      this.#work = signal?.aborted === true ? 'aborted' : 'ended';
      throw error;
    }
  }

  /** Runs the work of an inner `transaction()` in this one: no savepoint (ADR 0013). */
  async join<T>(
    work: (transaction: MssqlTransaction) => Promise<T>,
    signal: AbortSignal | undefined,
  ): Promise<T> {
    if (this.#work !== 'running') return this.#refuse(signal);
    return untilAborted(work(new MssqlTransaction(this, signal)), signal);
  }

  /**
   * Sends one statement in the line. The work may leave the call unread: its
   * failure then rejects the transaction, so it is no unhandled rejection. A
   * call refused after the end is one, since nothing else reports it, unless
   * the transaction rejected with the abort that also refuses the call.
   */
  query(
    sql: string,
    parameters: SqlServerParameters,
    signal: AbortSignal | undefined,
  ): Promise<readonly SqlServerRow[]> {
    if (this.#work !== 'running') {
      const refused = this.#refuse(signal);
      if (this.#work === 'aborted') refused.catch(reported);
      return refused;
    }
    const call = new StatementCall((resolve) => {
      if (this.#reader === STREAMING) throw this.#busy();
      // The line holds until mssql ends the request, also after an abort
      // rejected the caller, so the next call never meets EREQINPROG.
      resolve(
        untilAborted(
          this.#line.run(() => this.#send(sql, parameters, signal), { signal }),
          signal,
        ),
      );
    });
    const rejectUnread = () => call.rejectUnread();
    this.#unfinished.add(rejectUnread);
    call.succeeded(() => {
      this.#unfinished.delete(rejectUnread);
    });
    return call;
  }

  async #send(
    sql: string,
    parameters: SqlServerParameters,
    signal: AbortSignal | undefined,
  ): Promise<readonly SqlServerRow[]> {
    this.#refuseRolledBack();
    try {
      return await send(
        this.#driver,
        this.#transaction.request(),
        sql,
        parameters,
        signal,
      );
    } catch (error) {
      // An abort fails the statement with mssql's ECANCEL, and the work got
      // the reason of the signal in its place.
      if (this.#phase.name === 'rolled back by the server')
        this.#phase = {
          name: 'doomed',
          by: signal?.aborted === true ? signal.reason : error,
        };
      throw error;
    }
  }

  /**
   * Streams one statement in the line. The line holds until mssql ends the
   * request, also after a reader left early or an abort, so the next call
   * never meets EREQINPROG. In stream mode mssql emits a failure when the
   * server sends it, before the server's rollback of the transaction comes
   * (mssql/lib/tedious/request.js:521-527), so the end of the request, not the
   * failure, decides whether the transaction is doomed.
   */
  async *stream(
    sql: string,
    parameters: SqlServerParameters,
    signal: AbortSignal | undefined,
  ): AsyncGenerator<SqlServerRow, void, undefined> {
    if (this.#work !== 'running') await this.#refuse(signal);
    if (this.#reader === STREAMING) throw this.#busy();
    using held = new DisposableStack();
    held.use(await this.#line.acquire({ signal }));
    this.#refuseRolledBack();
    const statement = stream(
      this.#driver,
      this.#transaction.request(),
      sql,
      parameters,
      signal,
    );
    const line = held.move();
    void statement.ended.then((failures) => {
      if (this.#phase.name === 'rolled back by the server')
        this.#phase = { name: 'doomed', by: doom(this.#driver, failures) };
      line.dispose();
    });
    this.#reader = STREAMING;
    try {
      yield* statement.rows;
    } finally {
      this.#reader = IDLE;
    }
  }

  /**
   * A call while a stream of the transaction is open would wait in the line
   * for the stream, whose reader waits for the call: it never ends. SqlClient
   * refuses such a call too ("There is already an open DataReader associated
   * with this Connection which must be closed first").
   */
  #busy(): TypeError {
    return new TypeError(
      'A transaction runs one statement at a time, and a stream of it is open: leave the loop of the stream before the next call of the transaction.',
    );
  }

  /** The call came after the end. */
  async #refuse(signal: AbortSignal | undefined): Promise<never> {
    signal?.throwIfAborted();
    throw this.#over();
  }

  /**
   * Refuses a call in the line of a transaction that the server rolled back.
   * No statement runs then, so one that no failure doomed was ended by a work
   * that sent ROLLBACK and BEGIN TRANSACTION in one statement: a ROLLBACK alone
   * fails with 266, since sp_executesql compares the count of open
   * transactions. mssql would refuse the call with its own ENOTBEGUN or EABORT
   * (mssql/lib/base/transaction.js:74-77, :244-247).
   */
  #refuseRolledBack(): void {
    if (this.#phase.name === 'doomed') throw this.#phase.by;
    if (this.#phase.name === 'rolled back by the server') throw this.#over();
  }

  #over(): SqlServerTransactionAlreadyClosedError {
    return new SqlServerTransactionAlreadyClosedError(
      'The transaction has already been committed or rolled back.',
      undefined,
    );
  }

  /** Commits after the calls in the line. A transaction that the server rolled back rejects with the error that doomed it. */
  commit(): Promise<void> {
    return this.#line.run(
      async () => {
        this.#refuseRolledBack();
        try {
          await this.#transaction.commit();
        } catch (error) {
          throw mapTransactionError(this.#driver, error);
        }
      },
      { signal: undefined },
    );
  }

  /**
   * Rolls back after the calls in the line, unless the server already did:
   * no second rollback after XACT_ABORT. When the server ended the session,
   * it ended the transaction with it. After a COMMIT that the work sent there
   * is nothing to roll back, and the error of the work reaches the caller.
   */
  rollback(): Promise<void> {
    return this.#line.run(
      async () => {
        if (this.#phase.name !== 'open') return;
        try {
          await this.#transaction.rollback();
        } catch (error) {
          const failure = mapTransactionError(this.#driver, error);
          if (
            failure instanceof SqlServerConnectionClosedError ||
            failure instanceof SqlServerTransactionAlreadyClosedError
          )
            return;
          throw failure;
        }
      },
      { signal: undefined },
    );
  }
}

/**
 * Begins a transaction on a connection that `parent` gives, runs the work,
 * and commits when it resolves and gives the work's value; rolls back when it
 * throws, or left the failure of a statement unread, and rejects with that
 * error. `parent` is the data source's pool, or the pin of a reserved
 * connection.
 */
export async function transact<T>(
  driver: MssqlModule,
  parent: mssql.ConnectionPool,
  work: (transaction: MssqlTransaction) => Promise<T>,
  signal: AbortSignal | undefined,
  level: SqlServerIsolationLevel | undefined,
): Promise<T> {
  const open = new OpenTransaction(driver, parent);
  await open.begin(level, signal);
  let value: T;
  try {
    value = await open.run(work, signal);
  } catch (error) {
    await open.rollback();
    throw error;
  }
  await open.commit();
  return value;
}

/** The work's view of an open transaction. A host never makes one: `transaction()` gives it. */
export class MssqlTransaction implements SqlServerTransaction {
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
   * Gives the rows of the first result set of one statement as the server
   * sends them, on the session of this transaction (ADR 0015). Until the
   * reader leaves the loop, another call of the transaction is a TypeError.
   */
  stream(
    sql: string,
    parameters: SqlServerParameters,
    options?: { readonly signal?: AbortSignal },
  ): AsyncGenerator<SqlServerRow, void, undefined> {
    return this.#open.stream(sql, parameters, this.#joined(options?.signal));
  }

  /**
   * Joins this transaction: no savepoint (ADR 0013). The inner work takes the
   * outer signal and its own. A running transaction cannot change its
   * isolation level, so an inner `isolationLevel` is a TypeError.
   */
  async transaction<T>(
    work: (transaction: MssqlTransaction) => Promise<T>,
    options?: {
      readonly signal?: AbortSignal;
      readonly isolationLevel?: SqlServerIsolationLevel;
    },
  ): Promise<T> {
    if (options?.isolationLevel !== undefined)
      throw new TypeError(
        `A transaction that runs cannot change its isolation level, and an inner transaction joins the outer one; it got '${options.isolationLevel}'.`,
      );
    return this.#open.join(work, this.#joined(options?.signal));
  }

  #joined(signal: AbortSignal | undefined): AbortSignal | undefined {
    if (signal === undefined) return this.#signal;
    if (this.#signal === undefined) return signal;
    return AbortSignal.any([this.#signal, signal]);
  }
}
