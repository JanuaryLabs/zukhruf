import { randomUUID } from 'node:crypto';

import { type Clock, delay, timeout, untilAborted } from '@zukhruf/async';
import { FencingToken } from '@zukhruf/fencing';
import { LeaseController } from '@zukhruf/lease';
import { SqlServerDeclaration } from '@zukhruf/schema-drift/sqlserver';
import {
  type SqlServerQueryable as SchemaDriftSession,
  mapDriverError,
  quoteIdentifier,
} from '@zukhruf/sql/sqlserver';

import type { LockHandle } from '../../mutex/lease.ts';
import type { AcquireOptions, LockStore } from '../../mutex/lock-store.ts';
import { InProcessTurns } from '../../shared/in-process-turns.ts';
import { keyDigest } from '../../shared/key-digest.ts';

/**
 * One connection to SQL Server: only the methods that the store calls. No
 * driver object fits it as it is; a `Connection` of tedious fits it through a
 * small wrapper.
 */
export interface SqlServerSession {
  /** Runs one batch. Each parameter is an `nvarchar`. Resolves to the rows of the batch. */
  query(
    text: string,
    parameters: Record<string, string>,
  ): Promise<Record<string, unknown>[]>;
  on(event: 'error', listener: (error: Error) => void): unknown;
  /** Ends the session: closes the connection, or gives it back to its pool. */
  close(): void;
}

export interface SqlServerStoreOptions {
  /**
   * Gives a session. The store runs one batch on it, and then closes it. A
   * holder's lease counts from the moment the store has the session, so a
   * session that logs in at its first query spends that login from the lease,
   * and the lease ends on the holder before it ends on the server (#5973,
   * ADR 0047).
   */
  connect(): Promise<SqlServerSession>;
  /**
   * The schema of the table `zukhruf_mutex_leases` and the sequence
   * `zukhruf_mutex_tokens` that `install` made, and of the ledger of
   * schema-drift. Default: `'dbo'`.
   */
  schema?: string;
  /** Milliseconds between two renewals of a holder, and between two tries of a waiter. */
  heartbeatInterval: number;
  /**
   * Milliseconds after its last renewal, on the server's clock, at which the
   * lease of a holder ends and another store can take the key. A holder whose
   * renewals failed or got no answer for this long, from when the statement
   * of its last renewal that succeeded went to the server, stops: its signal
   * aborts. It must be larger than two heartbeat intervals, so a renewal has
   * more than one interval to answer. Default: 30,000.
   */
  leaseDuration?: number;
  /** The clock of the heartbeat and of the tries: `globalThis` in production, a fake clock in a test. */
  clock: Clock;
  /** Stops the check of `open`. */
  signal?: AbortSignal;
}

/** The lease table and the token sequence of the store in a schema. */
const objectsIn = (schema: string) => ({
  table: `${quoteIdentifier(schema)}.zukhruf_mutex_leases`,
  sequence: `${quoteIdentifier(schema)}.zukhruf_mutex_tokens`,
});

/**
 * The objects of the store in `schema`, with the ledger of schema-drift in
 * the same schema. Not exported: `install` applies it with rows 'keep' only,
 * since 'replace' would restart the sequence and give smaller tokens.
 */
const declaration = (schema: string) => {
  const { table, sequence } = objectsIn(schema);
  return new SqlServerDeclaration(
    [
      `CREATE TABLE ${table} (name binary(16) NOT NULL PRIMARY KEY, holder uniqueidentifier NULL, token bigint NOT NULL, renewed datetime2 NOT NULL, duration int NOT NULL)`,
      `CREATE SEQUENCE ${sequence} AS bigint START WITH 1 NO CACHE`,
    ],
    { name: '@zukhruf/mutex/sqlserver-store', ledgerSchema: schema },
  );
};

/**
 * The session of the store as schema-drift's check reads through it: each
 * parameter as the `nvarchar` that the session sends, a query that stops
 * when the signal aborts, and the driver's error as the class of
 * `@zukhruf/sql`, by which schema-drift knows a missing table.
 */
const checkedThrough = (
  session: SqlServerSession,
): Pick<SchemaDriftSession, 'query'> => ({
  query: async (sql, parameters, options) => {
    try {
      return await untilAborted(
        session.query(
          sql,
          Object.fromEntries(
            Object.entries(parameters).map(([name, value]) => [
              name,
              String(value),
            ]),
          ),
        ),
        options?.signal,
      );
    } catch (error) {
      throw mapDriverError(error);
    }
  },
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

/** Runs one statement; `sent` runs once the session is there, right before the statement goes to the server. */
type Run = (
  statement: string,
  parameters: Record<string, string>,
  sent?: () => void,
) => Promise<Record<string, unknown>[]>;

/**
 * Keeps a lease row in a table of SQL Server for each key. The holder renews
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
  readonly #options: SqlServerStoreOptions & { leaseDuration: number };
  readonly #statements: Statements;

  private constructor(
    options: SqlServerStoreOptions & { leaseDuration: number },
    schema: string,
  ) {
    this.#options = options;
    this.#statements = statementsOn(objectsIn(schema));
  }

  /**
   * Makes the lease table and the token sequence of the store in `schema`,
   * and their ledger rows, or rebuilds a stale one and keeps its rows and its
   * value, so a token never goes back. The host runs it before the first
   * `open`, with a role that may create in the schema. Default schema:
   * `'dbo'`.
   */
  static async install(
    session: SchemaDriftSession,
    options: { readonly schema?: string; readonly signal?: AbortSignal } = {},
  ): Promise<void> {
    await declaration(options.schema ?? 'dbo').apply(session, {
      ...options,
      rows: 'keep',
    });
  }

  /**
   * Checks on one session that `install` made the table and the sequence of
   * the schema, and gives the store. Throws `SchemaDriftError` of
   * `@zukhruf/schema-drift` when one is missing or stale, and runs no DDL. A
   * `leaseDuration` that is not larger than two heartbeat intervals throws
   * `RangeError` before the connect.
   */
  static async open(options: SqlServerStoreOptions): Promise<SqlServerStore> {
    const { heartbeatInterval, leaseDuration = 30_000 } = options;
    if (!(leaseDuration > 2 * heartbeatInterval)) {
      throw new RangeError(
        `leaseDuration (${leaseDuration} ms) must be larger than two heartbeat intervals (${2 * heartbeatInterval} ms), so a renewal has more than one interval to answer.`,
      );
    }
    const schema = options.schema ?? 'dbo';
    const session = await options.connect();
    // A driver can emit `error` after the close, and an `error` with no listener stops the process.
    session.on('error', () => {});
    try {
      await declaration(schema).check(checkedThrough(session), options);
    } finally {
      session.close();
    }
    return new SqlServerStore({ ...options, leaseDuration }, schema);
  }

  acquire(key: string, options?: AcquireOptions): Promise<LockHandle> {
    return this.#turns.acquire(key, options, async () => {
      const signal = options?.signal;
      const { clock, heartbeatInterval } = this.#options;
      for (;;) {
        const handle = await this.#try(key, signal);
        if (handle) return handle;
        await delay(heartbeatInterval, { clock, signal });
      }
    });
  }

  tryAcquire(key: string): Promise<LockHandle | undefined> {
    return this.#turns.tryAcquire(key, () => this.#try(key, undefined));
  }

  /** Reads the row of `key`, and never takes the key. */
  async isHeld(key: string): Promise<boolean> {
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
    const lease = new KeyLease(key, this.#run, this.#statements, this.#options);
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

  /** Runs one statement on a session of its own. */
  readonly #run: Run = async (statement, parameters, sent) => {
    const session = await this.#options.connect();
    // A driver can emit `error` after the close, and an `error` with no listener stops the process.
    session.on('error', () => {});
    try {
      sent?.();
      return await session.query(statement, parameters);
    } finally {
      session.close();
    }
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
  /** When the grant statement went to the server, on the clock. */
  #granted = 0;
  /** Aborts when the store stops holding: a release, or a lost lease. */
  readonly #done = new AbortController();

  constructor(
    key: string,
    run: Run,
    statements: Statements,
    {
      heartbeatInterval,
      leaseDuration,
      clock,
    }: SqlServerStoreOptions & { leaseDuration: number },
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
      () => (this.#granted = this.#clock.performance.now()),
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
   * Starts the heartbeat, counted from when the grant statement went to the
   * server: the server starts the lease when it runs the statement, which is
   * later, so the holder still stops before the lease can end. A count from
   * before the session came lost the lease at the first renewal when the
   * connect took longer than two intervals (#5973).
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
   * statement of the last renewal that succeeded went to the server: the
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
