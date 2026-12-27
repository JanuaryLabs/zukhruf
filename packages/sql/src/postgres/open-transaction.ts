import { setImmediate as afterPendingReactions } from 'node:timers/promises';

import { Lock, untilAborted } from '@zukhruf/async';

import {
  innerIsolationLevelRefused,
  joinedSignal,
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
 * The promise of a statement, or of an inner `transaction()` that is refused,
 * which knows whether the work reads its outcome: an `await`, a `catch` and a
 * `Promise.all` each call `then`.
 *
 * Copy ledger: copied to `StatementCall` of ../mssql/sqlserver-transaction.ts.
 * Mirror each fix in both classes until a third engine extracts them.
 */
class StatementCall<T> extends Promise<T> {
  readonly reading = { read: false };

  override then<Fulfilled = T, Rejected = never>(
    onFulfilled?: ((value: T) => Fulfilled | PromiseLike<Fulfilled>) | null,
    onRejected?: ((error: unknown) => Rejected | PromiseLike<Rejected>) | null,
  ): Promise<Fulfilled | Rejected> {
    this.reading.read = true;
    return super.then(onFulfilled, onRejected);
  }

  /** Calls one of the two when the call settles, before anything that waits for it goes on. Leaves the report of an unread failure to the transaction, so that it is no unhandled rejection. */
  settled(succeeded: () => void, failed: () => void): void {
    void super.then(succeeded, failed);
  }
}

/** A statement of the work that has not succeeded, or an inner `transaction()` that is refused. */
interface Statement {
  /** Its place in the order called. */
  readonly place: number;
  readonly reading: { readonly read: boolean };
  readonly signal: AbortSignal | undefined;
  /** `outlived`: its call had not settled when the work resolved, so the work never saw its outcome. */
  state: 'running' | 'settled' | 'outlived';
  /** What its call rejected with. */
  failure: { readonly error: unknown } | undefined;
}

/**
 * Asks Postgres whether a transaction is open. In one, the two change nothing;
 * in one that a failure aborted, Postgres refuses them with 25P02, and with
 * 25P01 when none is open. A COMMIT or ROLLBACK does not tell: outside a
 * transaction each succeeds, with a warning.
 */
export const ASK_OPEN = 'SAVEPOINT zukhruf_end; RELEASE zukhruf_end';

/**
 * Rolls back, and asks the same, also in a transaction that a failure aborted.
 * When none is open Postgres refuses the first statement with 25P01, and skips
 * the rest of the text.
 */
const ROLLBACK = 'ROLLBACK AND CHAIN; ROLLBACK';

/** Whether Postgres refused a statement because no transaction is open. */
export function noneOpen(error: unknown): boolean {
  return error instanceof PostgresError && error.sqlState === '25P01';
}

/**
 * Asks Postgres whether a transaction is open. Gives `undefined` when the
 * question failed without a word on that: Postgres refused it in a transaction
 * that a failure aborted, or a cancel stopped it. A transaction that was open
 * is then aborted, so its COMMIT gets the command tag ROLLBACK.
 */
export async function isOpen(
  send: (text: string) => Promise<unknown>,
): Promise<boolean | undefined> {
  try {
    await send(ASK_OPEN);
    return true;
  } catch (error) {
    return noneOpen(error) ? false : undefined;
  }
}

function alreadyClosed(): PostgresTransactionAlreadyClosedError {
  return new PostgresTransactionAlreadyClosedError(
    'The transaction has already been committed or rolled back.',
    undefined,
  );
}

/** The lent connections whose transaction has not ended. */
const TRANSACTING = new WeakSet<object>();

/**
 * Takes a lent connection for one transaction until the disposal, and refuses
 * it while another one runs there: both would share one server transaction,
 * and the end of one would end the other (ADR 0023). `connection` stands for
 * one lending: on postgres.js the `ReservedSql`, since a host can make two
 * queryables over it, and on pg the `Borrowed` that the package makes for each
 * lending. A caller checks its signal first: a call that already aborted takes
 * nothing.
 */
export function takeForTransaction(connection: object): Disposable {
  if (TRANSACTING.has(connection)) {
    throw new TypeError(
      'A transaction of the connection runs: run the call on the transaction that its work gets.',
    );
  }
  TRANSACTING.add(connection);
  return {
    [Symbol.dispose]: () => {
      TRANSACTING.delete(connection);
    },
  };
}

/** Postgres refuses each statement of an aborted transaction with 25P02, which names no cause. */
function namesNoCause(error: unknown): boolean {
  return error instanceof PostgresError && error.sqlState === '25P02';
}

/** The SQLSTATEs that leave open whether a COMMIT stored its rows, by their own words: a connection exception (class 08) and statement_completion_unknown (40003). */
const COMMIT_UNKNOWN = /^(?:08...|40003)$/;

/**
 * Whether the error of a COMMIT says that Postgres refused it, so that nothing
 * is stored: one of severity ERROR. After FATAL or PANIC the session is gone,
 * and nobody knows how far the COMMIT came, whether Postgres sent it or a
 * pooler that lost its server. pg gives the severity in the language of the
 * server (`lc_messages`), so a word other than ERROR leaves it open too.
 */
function refusedCommit(error: unknown): boolean {
  if (!(error instanceof PostgresError)) return false;
  const { cause, sqlState } = error;
  return (
    typeof cause === 'object' &&
    cause !== null &&
    'severity' in cause &&
    cause.severity === 'ERROR' &&
    !COMMIT_UNKNOWN.test(sqlState)
  );
}

/**
 * Sends ROLLBACK until it ran, and gives whether a transaction was open. A
 * cancel that reaches the server after its statement ended stops the next
 * statement, which can be the ROLLBACK.
 */
export async function untilRolledBack(
  send: (text: string) => Promise<unknown>,
): Promise<boolean> {
  for (;;) {
    try {
      await send(ROLLBACK);
      return true;
    } catch (error) {
      if (noneOpen(error)) return false;
      if (!(error instanceof PostgresError && error.sqlState === '57014'))
        throw error;
    }
  }
}

/** How a path runs a transaction. */
export interface TransactionSteps<T> {
  /** Runs the work, after BEGIN where the path waits for it. */
  readonly work: () => Promise<T>;
  /** Sends COMMIT, and gives the command tag of its answer, or `undefined` when Postgres said that no transaction was open. Rejects with the error that came for it. */
  readonly commit: () => Promise<string | undefined>;
  /** Settles once the connection is out of the transaction, or closed. Gives `false` when Postgres said that no transaction was open. Rejects only when the borrower of the connection gave it up. */
  readonly rollback: () => Promise<boolean>;
}

/** The failure of the ROLLBACK after a COMMIT that failed: the caller gets the error of the COMMIT, which is the cause. */
function rollbackAfterCommitFailed(): void {}

async function refusal(signal: AbortSignal | undefined): Promise<never> {
  signal?.throwIfAborted();
  throw alreadyClosed();
}

/**
 * One Postgres transaction, shared by a `transaction()` call and each inner
 * call that joins it (ADR 0021). It knows when the transaction is over, and
 * which failure ended it. Its adapter sends BEGIN, COMMIT and ROLLBACK when
 * `end` asks for them.
 */
export class OpenTransaction {
  readonly #send: SendStatement;
  /** The outcomes of the statements take their place here when each is sent, and the end of the transaction after them. */
  readonly #line = new Lock();
  /**
   * Each phase but `open` refuses a call. In `ending` COMMIT has not gone
   * out, so a refused call still fails the transaction. `aborted` is the end
   * by the signal of the transaction, which rejects with its reason.
   */
  #phase: 'open' | 'ending' | 'ended' | 'aborted' = 'open';
  /**
   * What Postgres told of the transaction: nothing before the answer to BEGIN,
   * then `begun`. After the tag of a ROLLBACK, the tags of that answer, until
   * Postgres says whether it ended the transaction or went to a savepoint.
   * After `ended by the work` rows can be stored, whatever fails.
   */
  #told: 'nothing' | 'begun' | readonly string[] | 'ended by the work' =
    'nothing';
  /** Each call refused while the transaction was ending. */
  readonly #refused: unknown[] = [];
  /** The failures since the last statement that succeeded, in the order sent. */
  #failures: unknown[] = [];
  /** The statements that have not succeeded, in the order called: the failure of one that nobody reads fails the transaction. */
  readonly #unfinished = new Set<Statement>();
  /** The transactions that run: the outermost one, then each inner one, opened on the one before it. */
  readonly #running = new Set<TransactionView>();
  #calls = 0;
  /** The place of the last statement whose success the work could see. */
  #lastSeen = 0;

  constructor(send: SendStatement) {
    this.#send = send;
  }

  /** Postgres accepted BEGIN. */
  began(): void {
    this.#told = 'begun';
  }

  get begun(): boolean {
    return this.#told !== 'nothing';
  }

  /**
   * The one place where a transaction ends, on each path (ADR 0022). It
   * settles once the connection is out of the transaction. Everything but an
   * answered COMMIT owes a ROLLBACK.
   */
  async end<T>(
    { work, commit, rollback }: TransactionSteps<T>,
    signal: AbortSignal | undefined,
  ): Promise<T> {
    const value = await this.#judged(
      this.#worked(work, rollback, signal),
      signal,
    );
    const command = await this.#commit(commit, rollback, signal);
    await this.#judged(this.committed(command), signal);
    return value;
  }

  /** Settles as a step whose failure means that the package committed nothing. */
  async #judged<T>(
    step: Promise<T>,
    signal: AbortSignal | undefined,
  ): Promise<T> {
    try {
      return await step;
    } catch (error) {
      throw this.#uncommitted(error, signal);
    }
  }

  /**
   * What the caller gets for a failure when the package committed nothing: the
   * reason of an abort before any other. Both would say that nothing is
   * stored, so an end that the work sent itself comes first: its COMMIT stored
   * rows, and a statement after its ROLLBACK ran on its own.
   */
  #uncommitted(error: unknown, signal: AbortSignal | undefined): unknown {
    if (this.#told === 'ended by the work') return alreadyClosed();
    return signal?.aborted === true ? signal.reason : error;
  }

  async #worked<T>(
    work: () => Promise<T>,
    rollback: () => Promise<boolean>,
    signal: AbortSignal | undefined,
  ): Promise<T> {
    try {
      const value = await work();
      // The work resolved, and the abort came while its statements ended.
      signal?.throwIfAborted();
      return value;
    } catch (error) {
      const wasOpen = await rollback();
      const failure = await this.rollbackFailure(error);
      if (this.begun && !wasOpen) this.#told = 'ended by the work';
      throw failure;
    }
  }

  /**
   * A COMMIT that failed owes a ROLLBACK too: a cancel can stop it before
   * Postgres ended the transaction, and its error does not say. That error
   * stays the one that the caller gets, also when the ROLLBACK fails. An
   * abort replaces it only when Postgres refused the COMMIT. After any other
   * error nobody knows whether the rows are stored, and the reason would say
   * that they are not.
   */
  async #commit(
    commit: () => Promise<string | undefined>,
    rollback: () => Promise<boolean>,
    signal: AbortSignal | undefined,
  ): Promise<string | undefined> {
    try {
      return await commit();
    } catch (error) {
      await rollback().catch(rollbackAfterCommitFailed);
      const failure = await this.rollbackFailure(error);
      throw refusedCommit(error) ? this.#uncommitted(failure, signal) : failure;
    }
  }

  /**
   * Runs the work of the transaction, which is over when the work settles or
   * the signal aborts, so before COMMIT or ROLLBACK goes out. A work that
   * resolves still rejects with a known failure that it did not read, as
   * `sql.begin` of postgres.js does (postgres/src/index.js, `uncaught`).
   *
   * A statement that something still waits for then belongs to a helper that
   * the work did not wait for. As Slonik does (`complete`,
   * slonik/src/routines/createTransactionScope.ts), the transaction waits for
   * the statements sent, and gives a helper one turn to go on: a failure or a
   * further call rejects it. It waits for no more than COMMIT would.
   */
  async run<T>(
    work: (transaction: PostgresQueryable) => Promise<T>,
    signal: AbortSignal | undefined,
  ): Promise<T> {
    try {
      const resolved = async () => {
        const outermost = new TransactionView(this, signal);
        this.#running.add(outermost);
        const result = await work(outermost);
        this.#workResolved();
        return result;
      };
      const value = await untilAborted(resolved(), signal);
      this.#rejectIncomplete();
      if (this.#helperWaits()) await this.settled();
      await afterPendingReactions();
      this.#rejectIncomplete();
      this.#phase = 'ended';
      return value;
    } catch (error) {
      this.#phase = signal?.aborted === true ? 'aborted' : 'ended';
      throw error;
    }
  }

  /** Waits for the outcome of each statement sent, and rejects with a failure that the work did not see. For a driver that sends COMMIT only after them. */
  async settled(): Promise<void> {
    using _recorded = await this.#line.acquire({ signal: undefined });
    this.#rejectIncomplete();
  }

  /**
   * Reads the command tags of the answer to a statement of the work, before
   * its outcome settles. An end that the work sent itself then lets no further
   * statement of the work through. At the end of the transaction Postgres
   * tells of each end, unless the work also opened another transaction, so
   * the tags matter for that one: `COMMIT` ended the transaction of the
   * package, also as `COMMIT; BEGIN` or `COMMIT AND CHAIN`. `ROLLBACK` is
   * the tag of a ROLLBACK TO SAVEPOINT too, so Postgres is asked which one it
   * was. A BEGIN that Postgres answers before that says it as well: behind it
   * the question finds the other transaction open. `PREPARE TRANSACTION` lets
   * later statements through: the work can still send its COMMIT PREPARED,
   * without which the prepared transaction keeps its locks.
   */
  async answered(
    commands: readonly string[],
    stillOpen: () => Promise<boolean | undefined>,
  ): Promise<void> {
    if (this.#told === 'ended by the work') return;
    for (const command of commands) {
      if (
        command === 'COMMIT' ||
        (Array.isArray(this.#told) && /^(?:BEGIN|START)/.test(command))
      ) {
        this.#endedByWork();
        return;
      }
      if (command === 'ROLLBACK') this.#told = commands;
    }
    // After the work, the COMMIT of the package can end it first.
    if (this.#told !== commands || this.#phase !== 'open') return;
    const open = await stillOpen();
    if (open === false) this.#endedByWork();
    // A later ROLLBACK has a question of its own.
    if (open === true && this.#told === commands) this.#told = 'begun';
  }

  #endedByWork(): void {
    this.#told = 'ended by the work';
    if (this.#phase === 'open') this.#phase = 'ending';
  }

  /**
   * Runs the work of an inner `transaction()` of `outer` in this one: no
   * savepoint, as on SQL Server (ADR 0013). A call that is refused, for its
   * place or for its isolation level, runs no work, and ends as a refused
   * statement does. When both hold, the place gives the error (ADR 0025).
   */
  join<T>(
    outer: TransactionView,
    work: (transaction: PostgresQueryable) => Promise<T>,
    isolationLevel: PostgresIsolationLevel | undefined,
    signal: AbortSignal | undefined,
  ): Promise<T> {
    if (this.#phase !== 'open') return this.#refuse(signal);
    const refused =
      this.#barred(outer) ??
      (isolationLevel === undefined
        ? undefined
        : { error: innerIsolationLevelRefused(isolationLevel) });
    if (refused === undefined) return this.#inner(work, signal);
    return this.#unsent(
      signal?.aborted === true ? { error: signal.reason } : refused,
      signal,
    );
  }

  async #inner<T>(
    work: (transaction: PostgresQueryable) => Promise<T>,
    signal: AbortSignal | undefined,
  ): Promise<T> {
    const inner = new TransactionView(this, signal);
    this.#running.add(inner);
    try {
      return await untilAborted(work(inner), signal);
    } finally {
      this.#running.delete(inner);
    }
  }

  /**
   * Why a call of `caller` cannot run, when it cannot. Only the innermost
   * transaction that runs can send a statement or open another one: a call
   * beside it would read and write between its statements, and no lock of
   * Postgres separates two units of one transaction (ADR 0024). The object of
   * an inner transaction that ended gives the error of a finished transaction,
   * also while another one runs: it has no end to wait for.
   */
  #barred(caller: TransactionView): { readonly error: Error } | undefined {
    if (!this.#running.has(caller)) return { error: alreadyClosed() };
    if ([...this.#running].at(-1) === caller) return undefined;
    return {
      error: new TypeError(
        'An inner transaction of the transaction runs: wait for its end, or run the call on the transaction that its work gets.',
      ),
    };
  }

  /**
   * Sends one statement of `caller`. The work may leave the call unread: its
   * failure then rejects the transaction, so it is no unhandled rejection. A
   * call refused after the end is one, since nothing else reports it.
   *
   * A signal that already aborted rejects with its reason and sends nothing:
   * the statement could commit, or its cancel could fail the transaction,
   * after the call rejected. A call that is barred sends nothing either.
   */
  query(
    caller: TransactionView,
    sql: string,
    parameters: readonly PostgresParameter[],
    signal: AbortSignal | undefined,
  ): Promise<readonly PostgresRow[]> {
    if (this.#phase !== 'open') return this.#refuse(signal);
    const unsent: Statement['failure'] =
      signal?.aborted === true
        ? { error: signal.reason }
        : this.#barred(caller);
    if (unsent !== undefined) return this.#unsent(unsent, signal);
    const outcome = this.#send(sql, parameters, signal);
    const call = new StatementCall<readonly PostgresRow[]>((resolve) => {
      resolve(untilAborted(outcome, signal));
    });
    const statement = this.#track(call, signal, undefined);
    void this.#line.run(() => this.#record(statement, outcome), {
      signal: undefined,
    });
    return call;
  }

  /**
   * Rejects a call that sends nothing. It counts as a statement that failed
   * (ADR 0022): when the work reads the failure, the transaction stays as it
   * is, and when nobody reads it, the transaction rejects with it.
   */
  #unsent(
    failure: { readonly error: unknown },
    signal: AbortSignal | undefined,
  ): Promise<never> {
    const call = new StatementCall<never>(() => {
      throw failure.error;
    });
    this.#track(call, signal, failure);
    return call;
  }

  /** Keeps a call in its place among the calls, until it succeeds. */
  #track(
    call: StatementCall<unknown>,
    signal: AbortSignal | undefined,
    failure: Statement['failure'],
  ): Statement {
    this.#calls += 1;
    const statement: Statement = {
      place: this.#calls,
      reading: call.reading,
      signal,
      state: 'running',
      failure,
    };
    const settle = () => {
      if (statement.state === 'running') statement.state = 'settled';
    };
    call.settled(() => {
      this.#lastSeen = Math.max(this.#lastSeen, statement.place);
      settle();
    }, settle);
    this.#unfinished.add(statement);
    return statement;
  }

  /**
   * Judges a COMMIT by its command tag: Postgres answers the COMMIT of an
   * aborted transaction with ROLLBACK, and no error. Rejects with the cause of
   * the rollback, or, when no statement of this transaction failed, with 25P02
   * (ADR 0014). With no transaction open, the work had ended its own.
   *
   * On postgres.js, a statement in the queue of the connection can still fail
   * after the decision to commit, when its own signal withdraws it before it
   * is sent. The other rows are stored, so the transaction resolves, and that
   * failure is an unhandled rejection when nobody reads it.
   */
  async committed(command: string | undefined): Promise<void> {
    using _recorded = await this.#line.acquire({ signal: undefined });
    if (command === undefined) {
      this.#told = 'ended by the work';
      throw alreadyClosed();
    }
    if (this.#told === 'ended by the work') throw alreadyClosed();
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

  /**
   * Refuses each further call, and marks the statements whose outcome the work
   * did not see. The server answers in order, so it had answered each
   * statement before one that succeeded, also when the driver settles the
   * failure of that statement a few reactions later than the success.
   */
  #workResolved(): void {
    if (this.#phase === 'aborted') return;
    this.#phase = 'ending';
    for (const statement of this.#unfinished)
      if (statement.state === 'running' && statement.place > this.#lastSeen)
        statement.state = 'outlived';
  }

  /** Whether something still waits for a statement after the work resolved: a helper that the work did not wait for. */
  #helperWaits(): boolean {
    return [...this.#unfinished].some(
      ({ reading, state }) => reading.read && state === 'outlived',
    );
  }

  /** Rejects with a failure that the work did not see: nobody read it, or it came after the work. An abort fails a call at once, before the statement has its outcome. */
  #rejectIncomplete(): void {
    if (this.#told === 'ended by the work') throw alreadyClosed();
    if (this.#refused.length > 0) throw this.#refused[0];
    for (const { reading, signal, state, failure } of this.#unfinished) {
      if (reading.read && state !== 'outlived') continue;
      if (failure !== undefined) throw failure.error;
      signal?.throwIfAborted();
    }
  }

  /** The call came after the end. Its failure is no unhandled rejection when the transaction reports it, or rejected with the abort that also refuses the call. */
  #refuse(signal: AbortSignal | undefined): Promise<never> {
    const refused = refusal(signal);
    if (this.#phase === 'aborted') refused.catch(reported);
    if (this.#phase === 'ending')
      refused.catch((error: unknown) => {
        this.#refused.push(error);
      });
    return refused;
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
      const { reading, signal, state } = statement;
      if (reading.read && state !== 'outlived')
        this.#unfinished.delete(statement);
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
      this,
      sql,
      parameters,
      joinedSignal(this.#signal, options?.signal),
    );
  }

  transaction<T>(
    work: (transaction: PostgresQueryable) => Promise<T>,
    options?: {
      readonly signal?: AbortSignal;
      readonly isolationLevel?: PostgresIsolationLevel;
    },
  ): Promise<T> {
    return this.#open.join(
      this,
      work,
      options?.isolationLevel,
      joinedSignal(this.#signal, options?.signal),
    );
  }
}
