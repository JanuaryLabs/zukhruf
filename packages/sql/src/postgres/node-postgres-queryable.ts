import { addAbortListener } from 'node:events';

import type pg from 'pg';

import { untilAborted } from '@zukhruf/async';

import {
  joinedSignal,
  refuseInnerIsolationLevel,
} from './inner-transaction.ts';
import {
  PostgresConnectionClosedError,
  PostgresError,
  serverFailure,
} from './postgres-error.ts';
import type {
  PostgresIsolationLevel,
  PostgresParameter,
  PostgresQueryable,
  PostgresRow,
} from './postgres-queryable.ts';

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

  /** Commits when the work resolves, and rolls back when it throws or the signal aborts. */
  async transaction(
    work: (transaction: PostgresQueryable) => Promise<void>,
    options?: {
      readonly signal?: AbortSignal;
      readonly isolationLevel?: PostgresIsolationLevel;
    },
  ): Promise<void> {
    const signal = options?.signal;
    const level = options?.isolationLevel;
    const borrowed = await borrow(this.#pool, signal);
    try {
      await borrowed.run(
        level === undefined ? 'BEGIN' : `BEGIN ISOLATION LEVEL ${level}`,
        [],
        signal,
      );
      await untilAborted(
        work(new NodePostgresTransaction(borrowed, signal)),
        signal,
      );
    } catch (error) {
      await borrowed.rollback();
      throw error;
    }
    await borrowed.finish('COMMIT', [], undefined);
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

/**
 * A client of the pool, with its backend process id. An abort while the pool
 * connects rejects at once with the reason, and the client that comes later
 * goes back to the pool.
 */
async function borrow(
  pool: pg.Pool,
  signal: AbortSignal | undefined,
): Promise<Borrowed> {
  const connecting = connect(pool);
  try {
    return await untilAborted(connecting, signal);
  } catch (error) {
    if (error === signal?.reason)
      // The caller already has the abort, so a failure of the late connect
      // reaches nobody. Any other error propagates.
      connecting.then(
        (late) => late.giveBack(),
        (failed: unknown) => {
          if (expected(failed)) return;
          throw failed;
        },
      );
    throw error;
  }
}

async function connect(pool: pg.Pool): Promise<Borrowed> {
  try {
    const client = await pool.connect();
    client.on('error', droppedSocket);
    try {
      return new Borrowed(pool, client, await backendPid(client));
    } catch (error) {
      client.off('error', droppedSocket);
      client.release(Error.isError(error) ? error : true);
      throw error;
    }
  } catch (error) {
    throw failure(error);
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

  /** Sends one statement; the client stays borrowed. */
  run(
    sql: string,
    parameters: readonly PostgresParameter[],
    signal: AbortSignal | undefined,
  ): Promise<readonly PostgresRow[]> {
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
    running.then(
      () => this.giveBack(),
      () => this.giveBack(),
    );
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
            this.#cancel(statement).catch((failed: unknown) => {
              // The caller already has the abort; a cancel that the server
              // refuses or that loses its connection reaches nobody.
              if (expected(failed)) return;
              throw failed;
            });
          });
    try {
      return (await untilAborted(running, signal)).rows;
    } catch (error) {
      throw failure(error);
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

/** An error of the server or of the connection: the failures that a late connect or a cancel can meet. */
function expected(error: unknown): boolean {
  return (
    error instanceof PostgresError ||
    error instanceof PostgresConnectionClosedError
  );
}

/**
 * pg gives an error that the server sent as pg-protocol's DatabaseError, with
 * the server's severity and the SQLSTATE in `code`
 * (pg-protocol/dist/parser.js:306-308), and a reset socket as Node's error
 * with the code ECONNRESET, which Prisma's pg adapter maps to ConnectionClosed
 * (@prisma/adapter-pg 7.10.1, dist/index.mjs:554-557).
 */
function failure(error: unknown): unknown {
  if (!Error.isError(error) || !('code' in error)) return error;
  if (
    'severity' in error &&
    typeof error.severity === 'string' &&
    typeof error.code === 'string'
  )
    return serverFailure(error.code, error.message, error);
  if (error.code === 'ECONNRESET')
    return new PostgresConnectionClosedError(error.message, error);
  return error;
}
