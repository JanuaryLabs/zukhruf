import { Lock, untilAborted } from '@zukhruf/async';

import {
  joinedSignal,
  refuseInnerIsolationLevel,
} from './inner-transaction.ts';
import {
  PostgresError,
  PostgresTransactionAlreadyClosedError,
} from './postgres-error.ts';
import type {
  PostgresIsolationLevel,
  PostgresParameter,
  PostgresQueryable,
  PostgresRow,
} from './postgres-queryable.ts';

/**
 * Sends one statement on the connection of the transaction, and settles with
 * the server's outcome, its error mapped. An abort asks the server to cancel
 * the statement; the outcome is still the server's, not the signal's reason.
 */
export type SendStatement = (
  sql: string,
  parameters: readonly PostgresParameter[],
  signal: AbortSignal | undefined,
) => Promise<readonly PostgresRow[]>;

/** The failure of a call that the transaction reports, when nobody reads the call. */
function reported(): void {}

/** Gives a failure that nobody else reports to Node, as an unhandled rejection. */
async function unhandled(error: unknown): Promise<never> {
  throw error;
}

/**
 * The promise of a statement, which knows whether the work reads its outcome:
 * an `await`, a `catch` and a `Promise.all` each call `then`.
 *
 * Copy ledger: copied to `StatementCall` of ../mssql/sqlserver-transaction.ts.
 * Mirror each fix in both classes until a third engine extracts them.
 */
class StatementCall extends Promise<readonly PostgresRow[]> {
  readonly reading = { read: false };

  override then<Fulfilled = readonly PostgresRow[], Rejected = never>(
    onFulfilled?:
      | ((rows: readonly PostgresRow[]) => Fulfilled | PromiseLike<Fulfilled>)
      | null,
    onRejected?: ((error: unknown) => Rejected | PromiseLike<Rejected>) | null,
  ): Promise<Fulfilled | Rejected> {
    this.reading.read = true;
    return super.then(onFulfilled, onRejected);
  }

  /** Leaves the report of an unread failure to the transaction, so that it is no unhandled rejection. */
  reportedByTransaction(): void {
    void super.then(undefined, reported);
  }
}

/** A statement of the work that has not succeeded. */
interface Statement {
  readonly reading: { readonly read: boolean };
  readonly signal: AbortSignal | undefined;
  /** What its call rejected with. */
  failure: { readonly error: unknown } | undefined;
}

/** Postgres refuses each statement of an aborted transaction with 25P02, which names no cause. */
function namesNoCause(error: unknown): boolean {
  return error instanceof PostgresError && error.sqlState === '25P02';
}

/**
 * One Postgres transaction, shared by a `transaction()` call and each inner
 * call that joins it (ADR 0021). It knows when the transaction is over, and
 * which failure ended it. Its adapter sends BEGIN, COMMIT and ROLLBACK.
 */
export class OpenTransaction {
  readonly #send: SendStatement;
  /** The outcomes of the statements take their place here when each is sent, and the end of the transaction after them. */
  readonly #line = new Lock();
  /** `aborted` is the end by the signal of the transaction, which rejects with its reason. */
  #phase: 'open' | 'ended' | 'aborted' = 'open';
  /** The failures since the last statement that succeeded, in the order sent. */
  #failures: unknown[] = [];
  /** The statements that have not succeeded, in the order called: the failure of one that nobody reads fails the transaction. */
  readonly #unfinished = new Set<Statement>();

  constructor(send: SendStatement) {
    this.#send = send;
  }

  /**
   * Runs the work of the transaction, which is over when the work settles or
   * the signal aborts, so before COMMIT or ROLLBACK goes out. A work that
   * resolves still rejects with a known failure that it did not read, as
   * `sql.begin` of postgres.js does (postgres/src/index.js, `uncaught`).
   */
  async run<T>(
    work: (transaction: PostgresQueryable) => Promise<T>,
    signal: AbortSignal | undefined,
  ): Promise<T> {
    let value: T;
    try {
      value = await this.join(work, signal);
    } catch (error) {
      this.#phase = signal?.aborted === true ? 'aborted' : 'ended';
      throw error;
    }
    this.#phase = 'ended';
    this.#rejectUnread();
    return value;
  }

  /** Waits for the outcome of each statement sent, and rejects with a failure that the work did not read. For a driver that sends COMMIT only after them. */
  async settled(): Promise<void> {
    using _recorded = await this.#line.acquire({ signal: undefined });
    this.#rejectUnread();
  }

  /** Runs the work of an inner `transaction()` in this one: no savepoint, as on SQL Server (ADR 0013). */
  async join<T>(
    work: (transaction: PostgresQueryable) => Promise<T>,
    signal: AbortSignal | undefined,
  ): Promise<T> {
    if (this.#phase !== 'open') return this.#refuse(signal);
    return untilAborted(work(new TransactionView(this, signal)), signal);
  }

  /**
   * Sends one statement. The work may leave the call unread: its failure then
   * rejects the transaction, so it is no unhandled rejection. A call refused
   * after the end is one, since nothing else reports it, unless the
   * transaction rejected with the abort that also refuses the call.
   *
   * A signal that already aborted rejects with its reason and sends nothing:
   * the statement could commit, or its cancel could fail the transaction,
   * after the call rejected.
   */
  query(
    sql: string,
    parameters: readonly PostgresParameter[],
    signal: AbortSignal | undefined,
  ): Promise<readonly PostgresRow[]> {
    if (this.#phase !== 'open') {
      const refused = this.#refuse(signal);
      if (this.#phase === 'aborted') refused.catch(reported);
      return refused;
    }
    const outcome =
      signal?.aborted === true
        ? undefined
        : this.#send(sql, parameters, signal);
    const call = new StatementCall((resolve) => {
      signal?.throwIfAborted();
      if (outcome !== undefined) resolve(untilAborted(outcome, signal));
    });
    call.reportedByTransaction();
    const statement: Statement = {
      reading: call.reading,
      signal,
      failure: undefined,
    };
    this.#unfinished.add(statement);
    if (outcome !== undefined)
      void this.#line.run(() => this.#record(statement, outcome), {
        signal: undefined,
      });
    return call;
  }

  /**
   * Judges a COMMIT by its command tag: Postgres answers the COMMIT of an
   * aborted transaction with ROLLBACK, and no error. Rejects with the cause of
   * the rollback, or, when no statement of this transaction failed, with 25P02
   * (ADR 0014).
   *
   * On postgres.js, a statement in the queue of the connection can still fail
   * after the decision to commit, when its own signal withdraws it before it
   * is sent. The other rows are stored, so the transaction resolves, and that
   * failure is an unhandled rejection when nobody reads it.
   */
  async committed(command: string): Promise<void> {
    using _recorded = await this.#line.acquire({ signal: undefined });
    if (command === 'COMMIT') {
      for (const { reading, failure } of this.#unfinished)
        if (!reading.read && failure !== undefined)
          void unhandled(failure.error);
      return;
    }
    if (this.#failures.length > 0) throw this.#cause();
    throw new PostgresError(
      '25P02',
      `Postgres ended the transaction in ${command}, not COMMIT: a statement on its connection failed.`,
      undefined,
    );
  }

  /** The error that the transaction rejects with after its ROLLBACK: what the work threw, or the failure behind it when that is a 25P02 (ADR 0014). */
  async rollbackFailure(error: unknown): Promise<unknown> {
    using _recorded = await this.#line.acquire({ signal: undefined });
    return namesNoCause(error) && this.#failures.length > 0
      ? this.#cause()
      : error;
  }

  /** Whether a statement of the transaction failed with this error. */
  failedWith(error: unknown): boolean {
    return this.#failures.includes(error);
  }

  /**
   * The failure that aborted the transaction on the server: the first that
   * Postgres sent and that names a cause. A driver can also fail a statement
   * that the server never saw, so another failure is the cause only when
   * Postgres sent none.
   */
  #cause(): unknown {
    const [first] = this.#failures;
    return (
      this.#failures.find(
        (error) => error instanceof PostgresError && !namesNoCause(error),
      ) ?? first
    );
  }

  /** An abort fails a call at once, before the statement has its outcome. */
  #rejectUnread(): void {
    for (const { reading, signal, failure } of this.#unfinished) {
      if (reading.read) continue;
      if (failure !== undefined) throw failure.error;
      signal?.throwIfAborted();
    }
  }

  /** The call came after the end. */
  async #refuse(signal: AbortSignal | undefined): Promise<never> {
    signal?.throwIfAborted();
    throw new PostgresTransactionAlreadyClosedError(
      'The transaction has already been committed or rolled back.',
      undefined,
    );
  }

  /**
   * Keeps a failure, and drops each one before a success as a cause: Postgres
   * refuses each statement of an aborted transaction until a ROLLBACK TO
   * SAVEPOINT, so the failures before a success were undone, or never aborted
   * the transaction. pgjdbc clears its `transactionFailCause` for the same
   * reason. The one exception is an empty statement, which Postgres answers in
   * an aborted transaction too: after it the cause is unknown.
   */
  async #record(
    statement: Statement,
    outcome: Promise<unknown>,
  ): Promise<void> {
    try {
      await outcome;
      this.#failures = [];
      this.#unfinished.delete(statement);
    } catch (error) {
      this.#failures.push(error);
      const { reading, signal } = statement;
      if (reading.read) this.#unfinished.delete(statement);
      else
        statement.failure = {
          error: signal?.aborted === true ? signal.reason : error,
        };
    }
  }
}

/** The work's view of an open transaction: each call runs in it, and an inner transaction joins it. */
class TransactionView implements PostgresQueryable {
  readonly #open: OpenTransaction;
  readonly #signal: AbortSignal | undefined;

  constructor(open: OpenTransaction, signal: AbortSignal | undefined) {
    this.#open = open;
    this.#signal = signal;
  }

  query(
    sql: string,
    parameters: readonly PostgresParameter[],
    options?: { readonly signal?: AbortSignal },
  ): Promise<readonly PostgresRow[]> {
    return this.#open.query(
      sql,
      parameters,
      joinedSignal(this.#signal, options?.signal),
    );
  }

  async transaction<T>(
    work: (transaction: PostgresQueryable) => Promise<T>,
    options?: {
      readonly signal?: AbortSignal;
      readonly isolationLevel?: PostgresIsolationLevel;
    },
  ): Promise<T> {
    refuseInnerIsolationLevel(options?.isolationLevel);
    return this.#open.join(work, joinedSignal(this.#signal, options?.signal));
  }
}
