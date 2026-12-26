import type postgres from 'postgres';

import { untilAborted } from '@zukhruf/async';

import { joinedSignal } from '../postgres/inner-transaction.ts';
import {
  OpenTransaction,
  isOpen,
  takeForTransaction,
  untilRolledBack,
} from '../postgres/open-transaction.ts';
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
   * so that the next call on the connection runs outside the transaction. A
   * second one while it runs rejects with a TypeError (ADR 0023).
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
      undefined,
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

  async query(
    sql: string,
    parameters: readonly PostgresParameter[],
    options?: { readonly signal?: AbortSignal },
  ): Promise<readonly PostgresRow[]> {
    const signal = options?.signal;
    // The borrower's `destroy()` cancels the statement on the server too.
    const cancelled = joinedSignal(signal, this.#returned.signal);
    const running = this.#counted(() =>
      run(this.#sql, sql, parameters, cancelled),
    );
    try {
      return await untilAborted(running, joinedSignal(signal, this.#lent));
    } catch (error) {
      this.#failed(error);
      throw error;
    }
  }

  /**
   * Commits when the work resolves and gives the work's value, and rolls back
   * when it throws or the signal aborts, as `PostgresJsReservedQueryable`
   * does.
   */
  transaction<T>(
    work: (transaction: PostgresQueryable) => Promise<T>,
    options?: {
      readonly signal?: AbortSignal;
      readonly isolationLevel?: PostgresIsolationLevel;
    },
  ): Promise<T> {
    return this.#counted(() =>
      onReserved(this.#sql, work, options?.signal, options?.isolationLevel, {
        returned: this.#returned.signal,
        lent: this.#lent,
        failed: (error) => this.#failed(error),
      }),
    );
  }

  /** Counts a call until it ended on the server, also when an abort rejected its caller before that. */
  async #counted<T>(start: () => Promise<T>): Promise<T> {
    this.#lent.throwIfAborted();
    this.#running += 1;
    const running = start();
    const end = () => {
      this.#running -= 1;
    };
    running.then(end, end);
    return running;
  }

  /** Tells `ended` of a connection that a call found closed. */
  #failed(error: unknown): void {
    if (
      error instanceof PostgresConnectionClosedError &&
      !this.#returned.signal.aborted
    )
      this.#ended.abort(error);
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
 * backend (ADR 0019). Two refusals leave the backend alive, so the statement
 * runs again. A cancel of an aborted call that reaches the server after that
 * call ended stops this statement instead, with 57014. In a transaction that a
 * failure aborted, also one whose ROLLBACK such a cancel stopped, Postgres
 * refuses it with 25P02, so a ROLLBACK goes before it. Any other outcome is
 * the end of the backend: the statement fails with 57P01, or the connection
 * closes under it.
 */
async function terminate(sql: postgres.ReservedSql): Promise<void> {
  const end = 'SELECT pg_terminate_backend(pg_backend_pid())';
  let text = end;
  for (;;) {
    try {
      await sql.unsafe(text);
      return;
    } catch (error) {
      if (hasCode(error, '25P02')) text = `ROLLBACK; ${end}`;
      else if (!hasCode(error, '57014')) return;
    }
  }
}

/** An error of postgres.js with this `code`: a SQLSTATE that the server sent, or a name of its own. */
function hasCode(error: unknown, code: string): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === code
  );
}

/**
 * A transaction in `sql.begin`, on a connection that postgres.js leases from
 * the pool for it. The body boxes the work's value: `sql.begin` awaits each
 * item of an array that its body gives (`UnwrapPromiseArray`), and the port
 * gives the value as the work gave it. postgres.js throws an error of its own
 * for a COMMIT that Postgres answered with ROLLBACK (postgres/src/index.js:330).
 *
 * `sql.begin` sends COMMIT and ROLLBACK itself, and postgres.js closes a
 * connection that it gets back inside a transaction (postgres/src/pool.js:745).
 * So no later call can run in this one, and an abort rejects at once.
 *
 * The question whether the transaction is still open goes out as the body
 * settles, in the flight of the COMMIT or ROLLBACK that `sql.begin` then sends.
 */
function inPool<T>(
  sql: postgres.Sql,
  work: (transaction: PostgresQueryable) => Promise<T>,
  signal: AbortSignal | undefined,
  level: PostgresIsolationLevel | undefined,
): Promise<T> {
  // The pool until `sql.begin` gives the connection that it leased: the work
  // gets its transaction only then.
  let connection: postgres.ISql = sql;
  const open: OpenTransaction = new OpenTransaction(
    async (text, parameters, statementSignal) => {
      const rows = await run(connection, text, parameters, statementSignal);
      await open.answered(commands(rows), () => asked(connection));
      return rows;
    },
  );
  let wasOpen: Promise<boolean | undefined> = Promise.resolve(true);
  const body = async (transaction: postgres.TransactionSql) => {
    signal?.throwIfAborted();
    connection = transaction;
    open.began();
    try {
      const value = await open.run(work, signal);
      signal?.throwIfAborted();
      return { value };
    } finally {
      wasOpen = asked(transaction);
    }
  };
  const inBegin = async (): Promise<T> => {
    const begun =
      level === undefined
        ? sql.begin(body)
        : sql.begin(`isolation level ${level}`, body);
    try {
      const { value } = await begun.signal(signal);
      return value;
    } catch (error) {
      if (hasCode(error, 'TRANSACTION_ROLLED_BACK'))
        await open.committed('ROLLBACK');
      throw mapDriverError(error);
    }
  };
  const ended = open.end(
    {
      work: inBegin,
      // `sql.begin` resolved, so Postgres answered its COMMIT with COMMIT.
      commit: async () => ((await wasOpen) === true ? 'COMMIT' : undefined),
      rollback: async () => (await wasOpen) !== false,
    },
    signal,
  );
  return untilAborted(ended, signal);
}

/** The lending of a connection to a borrower, which can end under a transaction. */
interface Lending {
  /** Aborts when the borrower gives the connection up. */
  readonly returned: AbortSignal;
  /** Aborts then too, and when a call found the connection closed. */
  readonly lent: AbortSignal;
  /** Takes the failure of the ROLLBACK, which the caller does not get. */
  readonly failed: (error: unknown) => void;
}

/**
 * One transaction on a reserved connection, with the round trips of elt's
 * PostgresLoad (ADR 0014). BEGIN goes out with the first statement of the
 * work, as Npgsql prepends it to the next command (`NpgsqlTransaction.Init`).
 * postgres.js sends each statement without waiting for the one before it, so
 * COMMIT goes out right after the statements that the work left unawaited.
 * A statement that goes out before the answer to BEGIN runs only in a
 * transaction (`runInTransaction`), so a BEGIN that Postgres refuses stores
 * nothing.
 *
 * When a borrower holds the connection, each step ends when the lending does.
 */
async function onReserved<T>(
  sql: postgres.ReservedSql,
  work: (transaction: PostgresQueryable) => Promise<T>,
  signal: AbortSignal | undefined,
  level: PostgresIsolationLevel | undefined,
  lending: Lending | undefined,
): Promise<T> {
  signal?.throwIfAborted();
  using _taken = takeForTransaction(sql);
  // The outcome of BEGIN, once it went out.
  const outcomes: Promise<void>[] = [];
  const begin = () => {
    if (outcomes.length > 0) return;
    const outcome = run(
      sql,
      level === undefined ? 'BEGIN' : `BEGIN ISOLATION LEVEL ${level}`,
      [],
      undefined,
    ).then(() => open.began());
    outcome.catch(reported);
    outcomes.push(outcome);
  };
  const send = async (
    text: string,
    parameters: readonly PostgresParameter[],
    statementSignal: AbortSignal | undefined,
  ) => {
    begin();
    if (open.begun) return run(sql, text, parameters, statementSignal);
    try {
      return await runInTransaction(sql, text, parameters, statementSignal);
    } catch (error) {
      // Outside a transaction: Postgres refused BEGIN, and that is the cause.
      // Any other failure goes out at once, in the order of the answers.
      if (error instanceof PostgresError && error.sqlState === '25P01')
        await Promise.all(outcomes);
      throw error;
    }
  };
  const open: OpenTransaction = new OpenTransaction(
    async (text, parameters, statementSignal) => {
      const rows = await send(text, parameters, statementSignal);
      await open.answered(commands(rows), () => asked(sql));
      return rows;
    },
  );
  return await open.end(
    {
      work: () =>
        untilAborted(
          open.run(work, joinedSignal(signal, lending?.returned)),
          lending?.lent,
        ),
      commit: async () => {
        begin();
        // In the flight of the COMMIT, since postgres.js waits for no answer.
        const wasOpen = asked(sql);
        const [command = ''] = commands(
          await untilAborted(run(sql, 'COMMIT', [], undefined), lending?.lent),
        );
        // Postgres answers the COMMIT after a BEGIN that it refused with COMMIT.
        await Promise.all(outcomes);
        // Outside a transaction too, so only a question that succeeded shows
        // that one was open: a question that failed in one aborted it.
        const open = await wasOpen;
        return open === true || command !== 'COMMIT' ? command : undefined;
      },
      rollback: async () => {
        if (outcomes.length === 0) return true;
        try {
          return await untilAborted(
            untilRolledBack((text) => run(sql, text, [], undefined)),
            lending?.lent,
          );
        } catch (error) {
          // The borrower gave the connection up: that is the error. Any other
          // failure is the end of the connection, and the error of the work
          // stays the one that the caller gets.
          lending?.returned.throwIfAborted();
          lending?.failed(error);
          return true;
        }
      },
    },
    signal,
  );
}

/** Asks Postgres whether a transaction is open on the connection. */
function asked(sql: postgres.ISql): Promise<boolean | undefined> {
  return isOpen((text) => run(sql, text, [], undefined));
}

/** One result of a text of several statements: postgres.js gives an array of them where it gives the rows of one statement. */
type Result = PostgresRow & readonly PostgresRow[];

/** The command tags of an answer of postgres.js, one for each statement of the text. A COPY is answered with a stream, which has none. */
function commands(answer: object): string[] {
  if ('command' in answer)
    return typeof answer.command === 'string' ? [answer.command] : [];
  return Array.isArray(answer) ? answer.flatMap(commands) : [];
}

/** The failure of a BEGIN, which each statement after it rejects with, and the transaction too. */
function reported(): void {}

/**
 * Two statements that change nothing in a transaction, and that Postgres
 * refuses outside one: with 25P01, also in the implicit transaction of a
 * pipeline or of a text of several statements.
 */
const ONLY_IN_TRANSACTION = [
  'SAVEPOINT zukhruf_begun',
  'RELEASE zukhruf_begun',
] as const;

/** A text that begins with a ROLLBACK TO SAVEPOINT. A comment in a comment hides it: the call then fails with 25P02. */
const BEGINS_WITH_ROLLBACK_TO =
  /^(?:[\s;]|--[^\n\r]*(?=[\n\r])|\/\*(?:[^*]+(?=\*)|\*(?!\/))*\*\/)*rollback\s+(?:(?:work|transaction)\s+)?to\b/i;

/**
 * Sends one statement that Postgres runs only in a transaction, before the
 * client knows whether BEGIN succeeded. Postgres skips the rest of a pipeline
 * up to its Sync, and the rest of a simple query, after an error. A text
 * without parameters can hold several statements, which only the simple
 * protocol takes. A text that begins with `ROLLBACK TO` goes as it is:
 * Postgres refuses it outside a transaction, and it must reach a transaction
 * that a failure aborted, where a SAVEPOINT is refused.
 */
function runInTransaction(
  sql: postgres.ReservedSql,
  text: string,
  parameters: readonly PostgresParameter[],
  signal: AbortSignal | undefined,
): Promise<readonly PostgresRow[]> {
  const [savepoint, release] = ONLY_IN_TRANSACTION;
  if (parameters.length === 0) {
    if (BEGINS_WITH_ROLLBACK_TO.test(text))
      return run(sql, text, parameters, signal);
    return sql
      .unsafe<Result[]>(`${savepoint};${release};\n${text}`)
      .signal(signal)
      .then(
        (answer) => {
          // The stream of a COPY.
          if (!Array.isArray(answer)) return answer;
          const [, , ...results] = answer;
          const [only] = results;
          return only !== undefined && results.length === 1 ? only : results;
        },
        (error: unknown) => {
          throw mapDriverError(error);
        },
      );
  }
  const statement = sql.unsafe(text, [...parameters], { prepare: true });
  const pipeline = sql.batch([
    sql.unsafe(savepoint, [], { prepare: false }),
    sql.unsafe(release, [], { prepare: false }),
    statement,
  ]);
  // The batch takes the cancel of each of its statements.
  void statement.signal(signal);
  return pipeline.then(
    ([, , rows]) => rows,
    (error: unknown) => {
      throw mapDriverError(error);
    },
  );
}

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
