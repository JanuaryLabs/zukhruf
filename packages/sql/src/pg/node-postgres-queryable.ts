import { addAbortListener } from 'node:events';

import type pg from 'pg';

import { untilAborted } from '@zukhruf/async';

import {
  joinedSignal,
  refuseInnerIsolationLevel,
} from '../postgres/inner-transaction.ts';
import {
  PostgresConnectionClosedError,
  mapDriverError,
} from '../postgres/postgres-error.ts';
import type {
  PostgresIsolationLevel,
  PostgresParameter,
  PostgresQueryable,
  PostgresRow,
} from '../postgres/postgres-queryable.ts';

/**
 * The port over a pg `Pool` of the host (ADR 0012). Each call borrows one
 * client of the pool; a transaction holds its client from BEGIN to COMMIT or
 * ROLLBACK. A client goes back to the pool when its last statement ends, also
 * after an abort rejected the caller.
 */
export class NodePostgresQueryable implements PostgresQueryable {
  readonly #pool: pg.Pool;

  constructor(pool: pg.Pool) {
    this.#pool = pool;
  }

  async query(
    sql: string,
    parameters: readonly PostgresParameter[],
    options?: { readonly signal?: AbortSignal },
  ): Promise<readonly PostgresRow[]> {
    const signal = options?.signal;
    const borrowed = await borrow(this.#pool, signal);
    return borrowed.finish(sql, parameters, signal);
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
    const borrowed = await borrow(this.#pool, signal);
    let value: T;
    try {
      await borrowed.run(
        level === undefined ? 'BEGIN' : `BEGIN ISOLATION LEVEL ${level}`,
        [],
        signal,
      );
      value = await untilAborted(
        work(new NodePostgresTransaction(borrowed, signal)),
        signal,
      );
    } catch (error) {
      await borrowed.rollback();
      throw error;
    }
    await borrowed.finish('COMMIT', [], undefined);
    return value;
  }
}

/** The work's view of a pg transaction: each call runs on its client, and an inner transaction joins it. */
class NodePostgresTransaction implements PostgresQueryable {
  readonly #borrowed: Borrowed;
  readonly #signal: AbortSignal | undefined;

  constructor(borrowed: Borrowed, signal: AbortSignal | undefined) {
    this.#borrowed = borrowed;
    this.#signal = signal;
  }

  query(
    sql: string,
    parameters: readonly PostgresParameter[],
    options?: { readonly signal?: AbortSignal },
  ): Promise<readonly PostgresRow[]> {
    return this.#borrowed.run(
      sql,
      parameters,
      joinedSignal(this.#signal, options?.signal),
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
      work(new NodePostgresTransaction(this.#borrowed, signal)),
      signal,
    );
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

/** The failure of a connect whose call an abort already rejected. */
function lateConnectFailed(): void {}

/**
 * The failure of the give-back after the last statement of a borrow: the
 * statement's own outcome already went to the caller through `#send`. It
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
 * A client of the pool, with its backend process id. An abort while the pool
 * connects rejects at once with the reason, and the client that comes later
 * goes back to the pool.
 */
async function borrow(
  pool: pg.Pool,
  signal: AbortSignal | undefined,
): Promise<Borrowed> {
  signal?.throwIfAborted();
  const connecting = connect(pool);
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

async function connect(pool: pg.Pool): Promise<Borrowed> {
  const client = await checkout(pool);
  client.on('error', droppedSocket);
  try {
    return new Borrowed(pool, client, await backendPid(client));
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
  readonly #client: pg.PoolClient;
  readonly #pid: number;

  constructor(pool: pg.Pool, client: pg.PoolClient, pid: number) {
    this.#pool = pool;
    this.#client = client;
    this.#pid = pid;
  }

  /**
   * Sends one statement; the client stays borrowed. A signal that already
   * aborted rejects with its reason and sends nothing, as `borrow` opens no
   * connection for it: a statement sent on it could commit with its
   * transaction after its call rejected, and its cancel would borrow another
   * client.
   */
  async run(
    sql: string,
    parameters: readonly PostgresParameter[],
    signal: AbortSignal | undefined,
  ): Promise<readonly PostgresRow[]> {
    signal?.throwIfAborted();
    return this.#send(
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
  ): Promise<readonly PostgresRow[]> {
    const running = this.#client.query<PostgresRow>(sql, [...parameters]);
    running
      .then(
        () => this.giveBack(),
        () => this.giveBack(),
      )
      .catch(giveBackFailed);
    return this.#send(running, signal);
  }

  /** Rolls back and gives the client back; a client whose ROLLBACK fails is destroyed, and the work's error stays the one that the caller gets. */
  async rollback(): Promise<void> {
    try {
      await this.#client.query('ROLLBACK');
    } catch (error) {
      this.#client.off('error', droppedSocket);
      this.#client.release(Error.isError(error) ? error : true);
      return;
    }
    this.giveBack();
  }

  giveBack(): void {
    this.#client.off('error', droppedSocket);
    this.#client.release();
  }

  /**
   * An abort rejects at once with the reason and asks the server to cancel
   * the statement with `pg_cancel_backend` on another client of the pool:
   * pg has no cancel in its API.
   */
  async #send(
    running: Promise<pg.QueryResult<PostgresRow>>,
    signal: AbortSignal | undefined,
  ): Promise<readonly PostgresRow[]> {
    const statement = { ended: false };
    const end = () => {
      statement.ended = true;
    };
    running.then(end, end);
    using _cancel =
      signal === undefined
        ? undefined
        : addAbortListener(signal, () => {
            this.#cancel(statement).catch(cancelFailed);
          });
    try {
      return (await untilAborted(running, signal)).rows;
    } catch (error) {
      throw mapDriverError(error);
    }
  }

  /**
   * Cancels the statement of this client unless it already ended. The cancel
   * waits for another client of the pool; a statement that ended meanwhile
   * gets no cancel, since the backend may run the next borrower's statement.
   */
  async #cancel(statement: { readonly ended: boolean }): Promise<void> {
    if (statement.ended) return;
    const canceller = await connect(this.#pool);
    if (statement.ended) {
      canceller.giveBack();
      return;
    }
    await canceller.finish(
      'SELECT pg_cancel_backend($1)',
      [this.#pid],
      undefined,
    );
  }
}
