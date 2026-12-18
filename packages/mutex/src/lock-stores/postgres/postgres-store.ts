import { addAbortListener } from 'node:events';

import { type Clock, untilAborted } from '@zukhruf/async';
import type { PostgresDatabase } from '@zukhruf/database/postgres';
import {
  type PostgresConnection,
  type PostgresDataSource,
  quoteIdentifier,
} from '@zukhruf/sql/postgres';

import type { LockHandle } from '../../mutex/lease.ts';
import type { AcquireOptions, LockStore } from '../../mutex/lock-store.ts';
import { keyDigest } from '../../shared/key-digest.ts';
import {
  type SessionLockDialect,
  SessionLocks,
} from '../session/session-lock-store.ts';

/** The granted advisory locks of a lock number in the database of the session. */
const lockRows = `FROM pg_catalog.pg_locks
  WHERE locktype = 'advisory'
    AND database = (SELECT oid FROM pg_catalog.pg_database WHERE datname = pg_catalog.current_database())
    AND objsubid = 1
    AND ((classid::bigint << 32) | objid::bigint) = $1::bigint
    AND granted`;

const heldQuery = `SELECT EXISTS (SELECT 1 ${lockRows}) AS held`;

/** Whether the session of the heartbeat holds the lock. */
const holdsQuery = `SELECT EXISTS (SELECT 1 ${lockRows} AND pid = pg_catalog.pg_backend_pid()) AS held`;

/**
 * Holds a session-level advisory lock of Postgres for each key, on a
 * connection of its own that the database reserves. The server releases the
 * lock when the session ends, so a holder that stops never leaves a key
 * locked. Every process on every machine that reaches one database shares the
 * locks.
 *
 * Callers in this process first line up in a queue in memory, so only the
 * first one gets a connection: one connection per held or waited key per
 * process, however many callers wait, and first-come order within the
 * process.
 */
export class PostgresStore implements LockStore {
  readonly #database: PostgresDatabase<PostgresDataSource>;
  /**
   * Makes the sequence of the store in the schema of the database, with the
   * ledger of schema-drift in the same schema, once for the database. Rows
   * 'keep' only, since 'replace' would restart the sequence and give smaller
   * tokens.
   */
  readonly #provision: (until: {
    readonly signal?: AbortSignal;
  }) => Promise<void>;
  readonly #locks: SessionLocks<PostgresConnection>;

  /** Runs no query. */
  constructor(
    database: PostgresDatabase<PostgresDataSource>,
    options: {
      /**
       * Milliseconds between two heartbeats of a holder, and the time limit
       * of each heartbeat: the longest time that a holder can work after its
       * session ended, before its signal aborts.
       */
      readonly heartbeatInterval: number;
      /** The clock of the heartbeat: `globalThis` in production, a fake clock in a test. */
      readonly clock: Clock;
    },
  ) {
    const sequence = `${quoteIdentifier(database.schema)}.zukhruf_mutex_tokens`;
    const declaration = {
      name: '@zukhruf/mutex/postgres-store',
      statements: [`CREATE SEQUENCE ${sequence} AS bigint CACHE 1`],
    };
    this.#database = database;
    this.#provision = (until) =>
      database.provision(declaration, { rows: 'keep', ...until });
    this.#locks = new SessionLocks(
      {
        connect: async (signal) => {
          const until = signal === undefined ? {} : { signal };
          await this.#provision(until);
          return database.reserve(until);
        },
        heartbeatInterval: options.heartbeatInterval,
        clock: options.clock,
      },
      postgresDialect(sequence),
    );
  }

  /** Provisions the sequence first, then waits on a reserved connection of its own. */
  acquire(key: string, options?: AcquireOptions): Promise<LockHandle> {
    return this.#locks.acquire(key, options);
  }

  /** Provisions the sequence first, then tries on a reserved connection of its own. */
  tryAcquire(key: string): Promise<LockHandle | undefined> {
    return this.#locks.tryAcquire(key);
  }

  /** Provisions the sequence first, then reads `pg_locks` with one query of the database, and never acquires the lock. */
  async isHeld(key: string): Promise<boolean> {
    await this.#provision({});
    const [row] = await this.#database.queryable.query(heldQuery, [
      lockNumber(key),
    ]);
    return row?.['held'] === true;
  }
}

/**
 * The number of the advisory lock of `key`: the first 8 bytes of the key
 * digest, as a signed 64-bit integer. Sent as text, because a JavaScript
 * number cannot hold 64 bits.
 */
export function lockNumber(key: string): string {
  return keyDigest(key).readBigInt64BE(0).toString();
}

function postgresDialect(
  sequence: string,
): SessionLockDialect<PostgresConnection> {
  return {
    lockName: lockNumber,
    wait: async (session, { name }, signal) => {
      // A timeout of the pool must not stop the wait.
      await session.query(
        'SET statement_timeout = 0; SET lock_timeout = 0',
        [],
      );
      // A cancel destroys the session (ADR 0023): no cancel on another connection.
      await untilAborted(
        session.query('SELECT pg_advisory_lock($1::bigint)', [name]),
        signal,
      );
    },
    try: async (session, { name }) => {
      const [row] = await session.query(
        'SELECT pg_try_advisory_lock($1::bigint) AS locked',
        [name],
      );
      return row?.['locked'] === true;
    },
    mint: async (session) => {
      const [row] = await session.query(
        'SELECT nextval($1::regclass)::text AS token',
        [sequence],
      );
      const token = row?.['token'];
      if (typeof token !== 'string') {
        throw new Error(
          `nextval of sequence ${JSON.stringify(sequence)} gave no number.`,
        );
      }
      return BigInt(token);
    },
    holds: async (session, { name }) => {
      const [row] = await session.query(holdsQuery, [name]);
      return row?.['held'] === true;
    },
    release: async (session, { name }) => {
      const [row] = await session.query(
        'SELECT pg_advisory_unlock($1::bigint) AS released',
        [name],
      );
      if (row?.['released'] !== true) return false;
      await session.query('RESET statement_timeout; RESET lock_timeout', []);
      return true;
    },
    watch: (session, ended) =>
      addAbortListener(session.ended, () => ended(session.ended.reason)),
    // The session holds nothing: it goes back to the pool with its own settings.
    giveBack: (session) => session.release(),
    destroy: (session) => session.destroy(),
  };
}
