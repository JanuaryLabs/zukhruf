import { addAbortListener } from 'node:events';

import type pg from 'pg';

import { type Clock, WaitGroup, timeout, untilAborted } from '@zukhruf/async';

import { joinedSignal } from '../postgres/inner-transaction.ts';
import {
  ASK_OPEN,
  OpenTransaction,
  isOpen,
  noneOpen,
  untilRolledBack,
} from '../postgres/open-transaction.ts';
import {
  PostgresConnectionClosedError,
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
 * The port over a pg `Pool` of the host (ADR 0012). Each call borrows one
 * client of the pool; a transaction holds its client from BEGIN to COMMIT or
 * ROLLBACK. A client goes back to the pool when its last statement ends, also
 * after an abort rejected the caller. `reserve` lends one client until its
 * borrower releases or destroys it (ADR 0019). A transaction waits at most 5
 * seconds of `clock` for the answer to a cancel of its statement (ADR 0022):
 * give `globalThis` in production, and a fake clock in a test.
 */
export class NodePostgresQueryable implements PostgresDataSource {
  readonly #pool: pg.Pool;
  readonly #clock: Clock;

  constructor(pool: pg.Pool, clock: Clock) {
    this.#pool = pool;
    this.#clock = clock;
  }

  async query(
    sql: string,
    parameters: readonly PostgresParameter[],
    options?: { readonly signal?: AbortSignal },
  ): Promise<readonly PostgresRow[]> {
    const signal = options?.signal;
    const borrowed = await borrow(this.#pool, this.#clock, signal);
    const { rows } = await untilAborted(
      borrowed.finish(sql, parameters, signal),
      signal,
    );
    return rows;
  }

  /** Commits when the work resolves and gives the work's value; rolls back when it throws or the signal aborts. */
  async transaction<T>(
    work: (transaction: PostgresQueryable) => Promise<T>,
    options?: {
      readonly signal?: AbortSignal;
      readonly isolationLevel?: PostgresIsolationLevel;
    },
  ): Promise<T> {
    const signal = options?.signal;
    const level = options?.isolationLevel;
    const borrowed = await borrow(this.#pool, this.#clock, signal);
    const open = opened(borrowed);
    return open.end(
      {
        work: () => begun(borrowed, open, work, signal, level),
        commit: async () => {
          const command = await borrowed.commit();
          await Promise.try(() => borrowed.giveBack()).catch(giveBackFailed);
          return command;
        },
        rollback: () => borrowed.finishWithRollback(),
      },
      signal,
    );
  }

  /**
   * Borrows one client of the pool, as each call does, and lends it to the
   * caller until `release()` or `destroy()`.
   */
  async reserve(options?: {
    readonly signal?: AbortSignal;
  }): Promise<PostgresConnection> {
    return new NodePostgresConnection(
      await borrow(this.#pool, this.#clock, options?.signal),
    );
  }
}

/** The transaction whose statements run on the client. */
function opened(borrowed: Borrowed): OpenTransaction {
  const open = new OpenTransaction(async (sql, parameters, signal) => {
    const result = await borrowed.run(sql, parameters, signal);
    // pg gives an array of results for a text of several statements.
    await open.answered(
      [result].flat().map(({ command }) => command),
      () => isOpen((text) => borrowed.run(text, [], undefined)),
    );
    return result.rows;
  });
  return open;
}

/** BEGIN on the client, then the work and the statements that it left unawaited, which pg runs before a COMMIT in any case: the caller commits or rolls back. */
async function begun<T>(
  borrowed: Borrowed,
  open: OpenTransaction,
  work: (transaction: PostgresQueryable) => Promise<T>,
  signal: AbortSignal | undefined,
  level: PostgresIsolationLevel | undefined,
): Promise<T> {
  await untilAborted(
    borrowed.run(
      level === undefined ? 'BEGIN' : `BEGIN ISOLATION LEVEL ${level}`,
      [],
      signal,
    ),
    signal,
  );
  open.began();
  const value = await open.run(work, signal);
  await open.settled();
  await borrowed.cancelsLanded();
  return value;
}

/**
 * One client of the pool, lent to one caller (ADR 0019): each call and each
 * transaction runs on it, so they share its session.
 *
 * Copy ledger: the lent, ended and busy states mirror `PostgresJsConnection`
 * of src/postgres-js/postgres-js-queryable.ts, which ends a connection its own
 * way (postgres.js has no destroy). Mirror each fix of the states in both
 * classes until a third connection extracts them.
 */
class NodePostgresConnection implements PostgresConnection {
  readonly #borrowed: Borrowed;
  readonly #ended = new AbortController();
  readonly #returned = new AbortController();
  /** Aborts when the server or the network ends the connection, or the borrower gives it up. */
  readonly #lent: AbortSignal;
  readonly #listening: Disposable;
  #transactions = 0;

  constructor(borrowed: Borrowed) {
    this.#borrowed = borrowed;
    this.#lent = AbortSignal.any([this.#ended.signal, this.#returned.signal]);
    this.#listening = borrowed.onEnd((cause) =>
      this.#ended.abort(
        new PostgresConnectionClosedError(
          'The server or the network ended the connection.',
          cause,
        ),
      ),
    );
  }

  get ended(): AbortSignal {
    return this.#ended.signal;
  }

  async query(
    sql: string,
    parameters: readonly PostgresParameter[],
    options?: { readonly signal?: AbortSignal },
  ): Promise<readonly PostgresRow[]> {
    this.#lent.throwIfAborted();
    const signal = options?.signal;
    const { rows } = await untilAborted(
      this.#borrowed.run(sql, parameters, signal),
      joinedSignal(signal, this.#lent),
    );
    return rows;
  }

  /** Commits when the work resolves and gives the work's value; rolls back when it throws or the signal aborts. */
  async transaction<T>(
    work: (transaction: PostgresQueryable) => Promise<T>,
    options?: {
      readonly signal?: AbortSignal;
      readonly isolationLevel?: PostgresIsolationLevel;
    },
  ): Promise<T> {
    this.#lent.throwIfAborted();
    this.#transactions += 1;
    try {
      return await this.#transact(
        work,
        options?.signal,
        options?.isolationLevel,
      );
    } finally {
      this.#transactions -= 1;
    }
  }

  /**
   * Each step ends at once when the connection ends or the borrower gives it
   * up. A COMMIT that the server stopped as it ended the session fails before
   * that, with the server's error. A client whose ROLLBACK fails, or whose
   * cancel got no answer, holds a session in an unknown state: it is destroyed,
   * and the work's error stays the one that the caller gets.
   */
  #transact<T>(
    work: (transaction: PostgresQueryable) => Promise<T>,
    signal: AbortSignal | undefined,
    level: PostgresIsolationLevel | undefined,
  ): Promise<T> {
    const open = opened(this.#borrowed);
    return open.end(
      {
        work: () =>
          untilAborted(
            begun(this.#borrowed, open, work, signal, level),
            this.#lent,
          ),
        commit: () => untilAborted(this.#borrowed.commit(), this.#lent),
        rollback: async () => {
          // Nothing to roll back, and the backend can still run a COMMIT that
          // went out before: a client with a statement running, such as this
          // ROLLBACK, takes its backend with it when it is given up.
          if (this.#ended.signal.aborted) return true;
          try {
            return await untilAborted(this.#borrowed.rollback(), this.#lent);
          } catch (error) {
            // The borrower gave the connection up: that is the error.
            this.#returned.signal.throwIfAborted();
            this.#destroy(
              error instanceof PostgresConnectionClosedError
                ? error
                : new PostgresConnectionClosedError(
                    'The connection was destroyed, because its ROLLBACK failed.',
                    error,
                  ),
            );
            return true;
          }
        },
      },
      signal,
    );
  }

  release(): void {
    if (this.#returned.signal.aborted) return;
    if (this.#borrowed.running || this.#transactions > 0) {
      this.destroy();
      return;
    }
    this.#returned.abort(
      new PostgresConnectionClosedError(
        'The borrower released the connection.',
        undefined,
      ),
    );
    this.#listening[Symbol.dispose]();
    this.#borrowed.giveBack();
  }

  destroy(): void {
    this.#destroy(
      new PostgresConnectionClosedError(
        'The borrower destroyed the connection.',
        undefined,
      ),
    );
  }

  /** Each later call rejects with the cause. */
  #destroy(cause: PostgresConnectionClosedError): void {
    if (this.#returned.signal.aborted) return;
    this.#returned.abort(cause);
    this.#listening[Symbol.dispose]();
    this.#borrowed.destroy(true);
  }

  async [Symbol.asyncDispose](): Promise<void> {
    this.release();
  }
}

/** The backend process id of each client, read once: a cancel names it. */
const BACKENDS = new WeakMap<pg.PoolClient, number>();

/**
 * pg-pool listens to the 'error' event of an idle client only; a client that
 * a call holds emits the error of a dropped socket there too, and with no
 * listener the process ends. The call on it rejects with the same error.
 */
function droppedSocket(): void {}

/**
 * The failure of the pg_terminate_backend that ends the backend of a client
 * destroyed while a statement ran: the client is gone, and nobody waits for
 * the end of its backend.
 */
function terminateFailed(): void {}

/** The failure of a connect whose call an abort already rejected. */
function lateConnectFailed(): void {}

/**
 * The failure of the give-back after the last statement of a borrow: the
 * statement's own outcome already went to the caller through `#outcome`. It
 * throws "Release called on client which has already been released"
 * (pg-pool/index.js:27) when another holder released the client while the
 * statement ran, as a test pool's disposal does for a client still checked
 * out.
 */
function giveBackFailed(): void {}

/**
 * The failure of a cancel: the call already rejected with the signal's
 * reason, and the statement runs on to its end, as after a cancel that came
 * too late. postgres.js drops a failed cancel the same way
 * (postgres/src/query.js:140, `this.cancel().catch(noop)`), and pg's native
 * client gives its cancel an empty callback (pg/lib/native/client.js:405).
 */
function cancelFailed(): void {}

/**
 * How long a cancel may wait for its answer, before the transaction closes its
 * client: the default `cancel_timeout` of postgres.js
 * (postgres/src/index.js:538), so that both drivers wait the same time. tedious
 * waits as long under mssql (`DEFAULT_CANCEL_TIMEOUT`).
 */
const CANCEL_TIMEOUT_MS = 5_000;

/**
 * A client of the pool, with its backend process id. An abort while the pool
 * connects rejects at once with the reason, and the client that comes later
 * goes back to the pool.
 */
async function borrow(
  pool: pg.Pool,
  clock: Clock,
  signal: AbortSignal | undefined,
): Promise<Borrowed> {
  signal?.throwIfAborted();
  const connecting = connect(pool, clock);
  try {
    return await untilAborted(connecting, signal);
  } catch (error) {
    if (error === signal?.reason)
      // The caller already has the abort, so the late connect has no caller:
      // its client goes back to the pool, and a failure is dropped. pg fails
      // a connect with errors that carry no code, as "Connection terminated
      // unexpectedly" (pg/lib/client.js:204) and pg-pool's "timeout exceeded
      // when trying to connect" (pg-pool/index.js:224), and the give-back
      // throws "Release called on client which has already been released"
      // when the host ended its pool first (pg-pool/index.js:27). A
      // rejection with no caller would end the host's process.
      connecting.then((late) => late.giveBack()).catch(lateConnectFailed);
    throw error;
  }
}

async function connect(pool: pg.Pool, clock: Clock): Promise<Borrowed> {
  const client = await checkout(pool);
  client.on('error', droppedSocket);
  try {
    return new Borrowed(pool, clock, client, await backendPid(client));
  } catch (error) {
    client.off('error', droppedSocket);
    client.release(Error.isError(error) ? error : true);
    throw mapDriverError(error);
  }
}

/**
 * A client of the pool. pg-pool refuses a connect once the host called
 * `pool.end()`, with an error that carries no code: "Cannot use a pool after
 * calling end on the pool" (pg-pool/index.js:190-193). It decides by its
 * `ending` field at the call, so the adapter reads the same field at the same
 * moment: a connect that began before the end and fails later keeps its own
 * error.
 */
async function checkout(pool: pg.Pool): Promise<pg.PoolClient> {
  const ended = pool.ending;
  try {
    return await pool.connect();
  } catch (error) {
    if (ended)
      throw new PostgresConnectionClosedError(
        'The host ended the pool before the call.',
        error,
      );
    throw mapDriverError(error);
  }
}

async function backendPid(client: pg.PoolClient): Promise<number> {
  const known = BACKENDS.get(client);
  if (known !== undefined) return known;
  const { rows } = await client.query<{ pid: number }>(
    'SELECT pg_backend_pid() AS pid',
  );
  const [row] = rows;
  if (row === undefined) throw new TypeError('pg_backend_pid() gave no row.');
  BACKENDS.set(client, row.pid);
  return row.pid;
}

/** One borrowed client: its statements run one at a time, in pg's own queue of the client. */
class Borrowed {
  readonly #pool: pg.Pool;
  /** The limit of each cancel runs on it. */
  readonly #clock: Clock;
  readonly #client: pg.PoolClient;
  readonly #pid: number;
  /** The statements sent on the client that have not ended. */
  #running = 0;
  /** The cancels sent to the server that have not landed. */
  readonly #cancels = new WaitGroup();
  /** The limit of each of these cancels: how long it may wait for its answer. */
  readonly #limits = new Set<AbortSignal>();

  constructor(pool: pg.Pool, clock: Clock, client: pg.PoolClient, pid: number) {
    this.#pool = pool;
    this.#clock = clock;
    this.#client = client;
    this.#pid = pid;
  }

  /**
   * Sends one statement, and settles with its outcome on the server, also
   * after an abort; the client stays borrowed. A signal that already
   * aborted rejects with its reason and sends nothing, as `borrow` opens no
   * connection for it: a statement sent on it could commit with its
   * transaction after its call rejected, and its cancel would borrow another
   * client.
   */
  async run(
    sql: string,
    parameters: readonly PostgresParameter[],
    signal: AbortSignal | undefined,
  ): Promise<pg.QueryResult<PostgresRow>> {
    signal?.throwIfAborted();
    return this.#outcome(
      this.#client.query<PostgresRow>(sql, [...parameters]),
      signal,
    );
  }

  /**
   * Sends the last statement of the borrow, and gives the client back when it
   * ends. pg-pool destroys a client whose connection ended
   * (pg-pool/index.js:392).
   */
  finish(
    sql: string,
    parameters: readonly PostgresParameter[],
    signal: AbortSignal | undefined,
  ): Promise<pg.QueryResult<PostgresRow>> {
    const running = this.#client.query<PostgresRow>(sql, [...parameters]);
    running
      .then(
        () => this.giveBack(),
        () => this.giveBack(),
      )
      .catch(giveBackFailed);
    return this.#outcome(running, signal);
  }

  /**
   * Commits, and gives `undefined` when no transaction was open. pg waits for
   * each answer, so the question goes in the text of the COMMIT, in the same
   * round trip. In a transaction that a failure aborted Postgres refuses the
   * question with 25P02 and skips the COMMIT, so the client is still in it, as
   * it can be after each COMMIT that failed.
   */
  async commit(): Promise<'COMMIT' | undefined> {
    try {
      await this.run(`${ASK_OPEN}; COMMIT`, [], undefined);
      return 'COMMIT';
    } catch (error) {
      if (noneOpen(error)) return undefined;
      throw error;
    }
  }

  /** Rolls back, and gives whether a transaction was open. */
  async rollback(): Promise<boolean> {
    const wasOpen = await untilRolledBack((text) =>
      this.run(text, [], undefined),
    );
    await this.cancelsLanded();
    return wasOpen;
  }

  /**
   * Waits for the cancels on their way to the server. One that lands after its
   * statement ended stops the next statement of the client, which can be the
   * COMMIT, or a call that comes after the transaction. postgres.js waits for
   * its own cancels too (postgres/src/connection.js:737, `cancelling`).
   * One that gets no answer in time can still stop a later statement, so the
   * client must close: the wait rejects, and each later wait does at once.
   */
  async cancelsLanded(): Promise<void> {
    try {
      await this.#cancels.wait({ signal: AbortSignal.any([...this.#limits]) });
    } catch (cause) {
      throw new PostgresConnectionClosedError(
        `The connection was closed, because a cancel of its statement got no answer in ${CANCEL_TIMEOUT_MS} ms.`,
        cause,
      );
    }
  }

  /** Rolls back and gives the client back; a client whose ROLLBACK fails, or whose cancel got no answer, is destroyed, and the work's error stays the one that the caller gets. */
  async finishWithRollback(): Promise<boolean> {
    let wasOpen: boolean;
    try {
      wasOpen = await this.rollback();
    } catch (error) {
      this.destroy(Error.isError(error) ? error : true);
      return true;
    }
    this.giveBack();
    return wasOpen;
  }

  giveBack(): void {
    this.#client.off('error', droppedSocket);
    this.#client.release();
  }

  /** A statement sent on the client has not ended. */
  get running(): boolean {
    return this.#running > 0;
  }

  /**
   * Removes the client from the pool, which ends its connection
   * (pg-pool/index.js:172-181). A backend that runs a statement reads the end
   * of its connection only after the statement, and holds its locks until
   * then, so another client of the pool ends it with pg_terminate_backend.
   */
  destroy(cause: Error | true): void {
    const running = this.running;
    this.#client.off('error', droppedSocket);
    this.#client.release(cause);
    if (running) this.#terminate().catch(terminateFailed);
  }

  /** Calls `ended` when the client's connection fails or ends, until the listening is disposed. */
  onEnd(ended: (cause: unknown) => void): Disposable {
    const failed = (error: Error) => ended(error);
    const closed = () => ended(undefined);
    this.#client.on('error', failed);
    this.#client.on('end', closed);
    return {
      [Symbol.dispose]: () => {
        this.#client.off('error', failed);
        this.#client.off('end', closed);
      },
    };
  }

  /**
   * The outcome of a statement on the server, its error mapped. An abort asks
   * the server to cancel the statement with `pg_cancel_backend` on another
   * client of the pool: pg has no cancel in its API.
   */
  async #outcome(
    running: Promise<pg.QueryResult<PostgresRow>>,
    signal: AbortSignal | undefined,
  ): Promise<pg.QueryResult<PostgresRow>> {
    this.#running += 1;
    const statement = { ended: false };
    using _cancel =
      signal === undefined
        ? undefined
        : addAbortListener(signal, () => {
            this.#cancel(statement).catch(cancelFailed);
          });
    try {
      return await running;
    } catch (error) {
      throw mapDriverError(error);
    } finally {
      statement.ended = true;
      this.#running -= 1;
    }
  }

  /**
   * Cancels the statement of this client unless it already ended. The cancel
   * waits for another client of the pool; a statement that ended meanwhile
   * gets no cancel, since the backend may run the next borrower's statement.
   */
  async #cancel(statement: { readonly ended: boolean }): Promise<void> {
    // A call, because the compiler keeps the first answer of statement.ended,
    // and the statement can end during the connect.
    const ended = () => statement.ended;
    if (ended()) return;
    const canceller = await connect(this.#pool, this.#clock);
    if (ended()) {
      canceller.giveBack();
      return;
    }
    using _landing = this.#cancels.add();
    using limit = timeout(CANCEL_TIMEOUT_MS, { clock: this.#clock });
    this.#limits.add(limit.signal);
    try {
      await canceller.finish(
        'SELECT pg_cancel_backend($1)',
        [this.#pid],
        undefined,
      );
    } finally {
      this.#limits.delete(limit.signal);
    }
  }

  async #terminate(): Promise<void> {
    const terminator = await connect(this.#pool, this.#clock);
    await terminator.finish(
      'SELECT pg_terminate_backend($1)',
      [this.#pid],
      undefined,
    );
  }
}
