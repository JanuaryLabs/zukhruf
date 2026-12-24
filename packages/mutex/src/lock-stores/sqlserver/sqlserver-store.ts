import { randomUUID } from 'node:crypto';

import { type Clock, delay, timeout, untilAborted } from '@zukhruf/async';
import type { SqlServerDatabase } from '@zukhruf/database/sqlserver';
import { FencingToken } from '@zukhruf/fencing';
import { LeaseController } from '@zukhruf/lease';
import {
  type SqlServerQueryable,
  type SqlServerRow,
  quoteIdentifier,
} from '@zukhruf/sql/sqlserver';

import type { LockHandle } from '../../mutex/lease.ts';
import type { AcquireOptions, LockStore } from '../../mutex/lock-store.ts';
import { InProcessTurns } from '../../shared/in-process-turns.ts';
import { keyDigest } from '../../shared/key-digest.ts';

/** The timing of the leases of a store. */
interface LeaseTiming {
  readonly heartbeatInterval: number;
  readonly leaseDuration: number;
  readonly clock: Clock;
}

/** The lease table and the token sequence of the store in a schema. */
const objectsIn = (schema: string) => ({
  table: `${quoteIdentifier(schema)}.zukhruf_mutex_leases`,
  sequence: `${quoteIdentifier(schema)}.zukhruf_mutex_tokens`,
});

type Objects = ReturnType<typeof objectsIn>;

/**
 * A compare and set: the store takes the key when its row is free or its
 * lease ended on the server's clock, or adds the row of a key that has none.
 * Of two stores that add one row, the second gets a duplicate key and no
 * grant. The token comes from the sequence in the same statement.
 */
const grantStatement = ({
  table,
  sequence,
}: Objects) => `DECLARE @granted TABLE (token bigint);
UPDATE ${table}
SET holder = CAST(@holder AS uniqueidentifier), token = NEXT VALUE FOR ${sequence}, renewed = SYSUTCDATETIME(), duration = CAST(@duration AS int)
OUTPUT inserted.token INTO @granted
WHERE name = CONVERT(binary(16), @name, 2)
  AND (holder IS NULL OR DATEADD(millisecond, duration, renewed) <= SYSUTCDATETIME());
IF @@ROWCOUNT = 0 AND NOT EXISTS (SELECT 1 FROM ${table} WHERE name = CONVERT(binary(16), @name, 2))
BEGIN
  BEGIN TRY
    INSERT INTO ${table} (name, holder, token, renewed, duration)
    OUTPUT inserted.token INTO @granted
    VALUES (CONVERT(binary(16), @name, 2), CAST(@holder AS uniqueidentifier), NEXT VALUE FOR ${sequence}, SYSUTCDATETIME(), CAST(@duration AS int));
  END TRY
  BEGIN CATCH
    IF ERROR_NUMBER() NOT IN (2601, 2627) THROW;
  END CATCH;
END;
SELECT CAST(token AS nvarchar(20)) AS token FROM @granted;`;

const renewStatement = ({
  table,
}: Objects) => `UPDATE ${table} SET renewed = SYSUTCDATETIME()
WHERE name = CONVERT(binary(16), @name, 2) AND holder = CAST(@holder AS uniqueidentifier);
SELECT @@ROWCOUNT AS count;`;

const releaseStatement = ({
  table,
}: Objects) => `UPDATE ${table} SET holder = NULL
WHERE name = CONVERT(binary(16), @name, 2) AND holder = CAST(@holder AS uniqueidentifier);
SELECT @@ROWCOUNT AS count;`;

const heldStatement = ({ table }: Objects) => `SELECT CASE WHEN EXISTS (
  SELECT 1 FROM ${table}
  WHERE name = CONVERT(binary(16), @name, 2)
    AND holder IS NOT NULL
    AND DATEADD(millisecond, duration, renewed) > SYSUTCDATETIME()
) THEN 1 ELSE 0 END AS held;`;

/** The four statements of the store on the objects of its schema. */
const statementsOn = (objects: Objects) => ({
  grant: grantStatement(objects),
  renew: renewStatement(objects),
  release: releaseStatement(objects),
  held: heldStatement(objects),
});

type Statements = ReturnType<typeof statementsOn>;

/** Runs one statement; `sent` runs right before the call to the queryable, which may borrow a connection and log in first. */
type Run = (
  statement: string,
  parameters: Readonly<Record<string, string>>,
  sent?: () => void,
) => Promise<readonly SqlServerRow[]>;

/**
 * Keeps a lease row in a table of SQL Server for each key, with each
 * statement on the queryable of its database. The holder renews
 * its row each `heartbeatInterval`, and another store takes the key when the
 * lease ended on the server's clock, `leaseDuration` after its last renewal.
 * Thus a holder that vanished loses its key also when the server never sees
 * its session end. Every process on every machine that reaches one database
 * shares the keys.
 *
 * Callers in this process first line up in a queue in memory, so only the
 * first one tries the key: one try per key per process, however many callers
 * wait, and first-come order within the process.
 */
export class SqlServerStore implements LockStore {
  readonly #turns = new InProcessTurns();
  readonly #queryable: SqlServerQueryable;
  /**
   * Makes the lease table and the token sequence of the store in the schema
   * of the database, with the ledger of schema-drift in the same schema, once
   * for the database. Rows 'keep' only, since 'replace' would restart the
   * sequence and give smaller tokens.
   */
  readonly #provision: (until: {
    readonly signal?: AbortSignal;
  }) => Promise<void>;
  readonly #timing: LeaseTiming;
  readonly #statements: Statements;

  /**
   * Runs no query. Throws RangeError when `leaseDuration` is not larger than
   * two heartbeat intervals.
   */
  constructor(
    database: SqlServerDatabase,
    options: {
      /** Milliseconds between two renewals of a holder, and between two tries of a waiter. */
      readonly heartbeatInterval: number;
      /**
       * Milliseconds after its last renewal, on the server's clock, at which
       * the lease of a holder ends and another store can take the key. A
       * holder whose renewals failed or got no answer for this long, from
       * when the statement of its last renewal that succeeded was called,
       * stops: its signal aborts. It must be larger than two heartbeat
       * intervals, so a renewal has more than one interval to answer.
       * Default: 30,000.
       */
      readonly leaseDuration?: number;
      /** The clock of the heartbeat and of the tries: `globalThis` in production, a fake clock in a test. */
      readonly clock: Clock;
    },
  ) {
    const { heartbeatInterval, leaseDuration = 30_000, clock } = options;
    if (!(leaseDuration > 2 * heartbeatInterval)) {
      throw new RangeError(
        `leaseDuration (${leaseDuration} ms) must be larger than two heartbeat intervals (${2 * heartbeatInterval} ms), so a renewal has more than one interval to answer.`,
      );
    }
    const objects = objectsIn(database.schema);
    const declaration = {
      name: '@zukhruf/mutex/sqlserver-store',
      statements: [
        `CREATE TABLE ${objects.table} (name binary(16) NOT NULL PRIMARY KEY, holder uniqueidentifier NULL, token bigint NOT NULL, renewed datetime2 NOT NULL, duration int NOT NULL)`,
        `CREATE SEQUENCE ${objects.sequence} AS bigint START WITH 1 NO CACHE`,
      ],
    };
    this.#queryable = database.queryable;
    this.#provision = (until) =>
      database.provision(declaration, { rows: 'keep', ...until });
    this.#timing = { heartbeatInterval, leaseDuration, clock };
    this.#statements = statementsOn(objects);
  }

  /** Provisions the table and the sequence first, then tries the key each heartbeat interval until a grant. */
  acquire(key: string, options?: AcquireOptions): Promise<LockHandle> {
    return this.#turns.acquire(key, options, async () => {
      const signal = options?.signal;
      await this.#provision(signal === undefined ? {} : { signal });
      const { clock, heartbeatInterval } = this.#timing;
      for (;;) {
        const handle = await this.#try(key, signal);
        if (handle) return handle;
        await delay(heartbeatInterval, { clock, signal });
      }
    });
  }

  /** Provisions the table and the sequence first, then tries the key once. */
  tryAcquire(key: string): Promise<LockHandle | undefined> {
    return this.#turns.tryAcquire(key, async () => {
      await this.#provision({});
      return this.#try(key, undefined);
    });
  }

  /** Provisions the table and the sequence first, then reads the row of `key`, and never takes the key. */
  async isHeld(key: string): Promise<boolean> {
    await this.#provision({});
    const [row] = await this.#run(this.#statements.held, {
      name: leaseName(key),
    });
    return row?.held === 1;
  }

  /** Tries the key once. A cancel rejects at once, and a grant that comes after the cancel is released. */
  async #try(
    key: string,
    signal: AbortSignal | undefined,
  ): Promise<LockHandle | undefined> {
    signal?.throwIfAborted();
    const lease = new KeyLease(key, this.#run, this.#statements, this.#timing);
    const granting = lease.grant();
    let token: FencingToken | undefined;
    try {
      token = await untilAborted(granting, signal);
    } catch (error) {
      if (signal?.aborted && error === signal.reason) {
        void granting.then(
          (late) => (late ? lease.release() : undefined),
          () => {},
        );
      }
      throw error;
    }
    return token && lease.hold(token);
  }

  /** Runs one statement on the queryable of the database (ADR 0050). */
  readonly #run: Run = (statement, parameters, sent) => {
    sent?.();
    return this.#queryable.query(statement, parameters);
  };
}

/**
 * The name of the lease row of `key`: the first 16 bytes of the key digest,
 * as 32 hex characters. The batch converts them to the `binary(16)` of the
 * row.
 */
export function leaseName(key: string): string {
  return keyDigest(key).subarray(0, 16).toHex();
}

/** One grant of one key: its row, its holder ID, and its heartbeat. */
class KeyLease {
  readonly #key: string;
  readonly #run: Run;
  readonly #statements: Statements;
  readonly #heartbeatInterval: number;
  readonly #leaseDuration: number;
  readonly #clock: Clock;
  readonly #row: { name: string; holder: string };
  readonly #lease: LeaseController;
  /** When the store called the grant statement, on the clock. */
  #granted = 0;
  /** Aborts when the store stops holding: a release, or a lost lease. */
  readonly #done = new AbortController();

  constructor(
    key: string,
    run: Run,
    statements: Statements,
    { heartbeatInterval, leaseDuration, clock }: LeaseTiming,
  ) {
    this.#key = key;
    this.#run = run;
    this.#statements = statements;
    this.#heartbeatInterval = heartbeatInterval;
    this.#leaseDuration = leaseDuration;
    this.#clock = clock;
    this.#row = { name: leaseName(key), holder: randomUUID() };
    this.#lease = new LeaseController(key);
  }

  /** The token of a grant, or `undefined` when another holder has the key. */
  async grant(): Promise<FencingToken | undefined> {
    const [row] = await this.#run(
      this.#statements.grant,
      { ...this.#row, duration: String(this.#leaseDuration) },
      () => {
        this.#granted = this.#clock.performance.now();
      },
    );
    if (row === undefined) return undefined;
    if (typeof row.token !== 'string') {
      throw new Error(
        `The grant of ${JSON.stringify(this.#key)} gave no token.`,
      );
    }
    return new FencingToken(BigInt(row.token));
  }

  /**
   * Starts the heartbeat, counted from when the store called the grant
   * statement: the server starts the lease when it runs the statement, which
   * is later, after a borrow of a connection and a login, so the holder
   * still stops before the lease can end (ADR 0047, ADR 0050).
   */
  hold(token: FencingToken): LockHandle {
    void this.#beat(this.#granted);
    return {
      token,
      signal: this.#lease.signal,
      [Symbol.asyncDispose]: () => this.release(),
    };
  }

  /**
   * Renews the row each interval. A renewal that touches no row means that
   * another store took the key, and the holder stops at once. A renewal that
   * fails with an error is tried again each second, or each interval when
   * that is shorter, as Consul's `RenewPeriodic` does (ADR 0044). The holder
   * stops when no renewal succeeded within the lease, counted from when the
   * store called the statement of the last renewal that succeeded: the
   * server counts the lease from a time after that, on its own clock, so the
   * holder stops before the lease can end. A renewal may take until then, as
   * a renewal of etcd or Consul may take until the lease's TTL (ADR 0042).
   */
  async #beat(started: number): Promise<void> {
    const interval = this.#heartbeatInterval;
    const retry = Math.min(interval, 1_000);
    const clock = this.#clock;
    const done = this.#done.signal;
    let renewed = started;
    let next = started + interval;
    /** The error of the last renewal since the last one that succeeded. */
    let failure: { cause: unknown } | undefined;
    try {
      for (;;) {
        const deadline = renewed + this.#leaseDuration;
        const now = clock.performance.now();
        // A try that the deadline cut loses the lease now, not after a timer.
        if (now < deadline) {
          await delay(Math.max(Math.min(next, deadline) - now, 0), {
            clock,
            signal: done,
          });
        }
        const start = clock.performance.now();
        const left = deadline - start;
        if (left <= 0) {
          throw new Error(
            `No renewal of ${JSON.stringify(this.#key)} succeeded within the lease of ${this.#leaseDuration} ms.`,
            failure,
          );
        }
        using limit = timeout(left, { clock });
        let sent = start;
        let row: Record<string, unknown> | undefined;
        try {
          [row] = await untilAborted(
            this.#run(this.#statements.renew, this.#row, () => {
              sent = clock.performance.now();
            }),
            AbortSignal.any([done, limit.signal]),
          );
        } catch (error) {
          if (done.aborted) return;
          failure = { cause: error };
          next = clock.performance.now() + retry;
          continue;
        }
        if (row?.count !== 1) {
          throw new Error(
            `Another store took the key ${JSON.stringify(this.#key)}.`,
          );
        }
        renewed = sent;
        next = renewed + interval;
        failure = undefined;
      }
    } catch (cause) {
      if (!done.aborted) this.#lose(cause);
    }
  }

  /** Another holder can have the key now: at once, or when the lease ends on the server's clock. */
  #lose(cause: unknown): void {
    this.#done.abort();
    this.#lease.lose(cause);
  }

  async release(): Promise<void> {
    if (this.#done.signal.aborted) return;
    this.#done.abort();
    try {
      const [row] = await this.#run(this.#statements.release, this.#row);
      if (row?.count !== 1) {
        throw new Error(
          `Another store took the key ${JSON.stringify(this.#key)} before the release.`,
        );
      }
    } catch (cause) {
      this.#lease.lose(cause);
      return;
    }
    this.#lease.end();
  }
}
