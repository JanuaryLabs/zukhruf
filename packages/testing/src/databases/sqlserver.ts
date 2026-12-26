import { hash, randomUUID } from 'node:crypto';
import { addAbortListener } from 'node:events';
import { readFile } from 'node:fs/promises';

import sql from 'mssql';
import pMemoize from 'p-memoize';

import { untilAborted } from '@zukhruf/async';
import {
  type CancelOptions,
  type Container,
  type ContainerCreateRequest,
  ContainerNotFoundError,
} from '@zukhruf/docker';

import { retryUntilReady } from '../async/retry-until-ready.ts';
import type { ServiceContainer } from '../docker/service-container.ts';
import {
  DockerTestbed,
  type DockerTestbedOptions,
  type ServiceOptions,
} from '../docker/testbed.ts';
import { forLogMessage } from '../docker/wait-strategy.ts';
import { ENDED, KIND_LABEL } from './collector.ts';
import type { Database, DatabaseOptions } from './database.ts';
import { dataMebibytes, engineShare } from './engine-share.ts';
import {
  createRecordedLogin,
  createSharedDatabase,
} from './shared-database.ts';
import {
  type SqlServerServer,
  connectionString,
  dropLogin,
  sqlserver,
} from './sqlserver-collector.ts';

export type { DockerTestbedOptions } from '../docker/testbed.ts';
export type { Database, DatabaseOptions } from './database.ts';

/** The options of the fixture: the image is its own (ADR 0051), so a test names none. */
export type SqlServerOptions = Omit<DatabaseOptions, 'image'>;

/** Microsoft builds SQL Server for amd64 only, and the Dockerfile installs an amd64 package. */
const PLATFORM = 'linux/amd64';

/** The architectures that an engine reports in its `Architecture` when it runs amd64 natively. */
const NATIVE_ARCHITECTURES = new Set(['x86_64', 'amd64']);

/** The application lock in master that each CREATE DATABASE of a server takes first. */
const CREATE_DATABASE_LOCK = '@zukhruf/testing CREATE DATABASE';

/**
 * The batch that runs `body` under the lock of the creates. A `body` that
 * fails leaves the release to the end of the session (ADR 0044).
 */
const createLockedBatch = (body: string): string =>
  `DECLARE @locked int;
EXEC @locked = sys.sp_getapplock @Resource = N'${CREATE_DATABASE_LOCK}', @LockMode = 'Exclusive', @LockOwner = 'Session', @LockTimeout = -1;
IF @locked < 0 THROW 50000, 'sp_getapplock did not grant the lock of CREATE DATABASE', 1;
${body}
EXEC sys.sp_releaseapplock @Resource = N'${CREATE_DATABASE_LOCK}', @LockOwner = 'Session';`;

/** Runs `text` on `pool`; the abort of `signal` cancels it on the server (ADR 0045). */
async function cancellableQuery<Row>(
  pool: sql.ConnectionPool,
  text: string,
  signal: AbortSignal | undefined,
): Promise<sql.IResult<Row>> {
  const request = pool.request();
  using _cancelling =
    signal === undefined
      ? undefined
      : addAbortListener(signal, () => request.cancel());
  return await request.query<Row>(text);
}

/** The prefix of the name of a database of the stock: made ahead, empty, and taken by a rename (ADR 0052). */
const STOCK_PREFIX = 'zukhruf_stock_';

/** The prefix of a database of the stock while it is made: it takes the stock's name once AUTO_CLOSE is off. */
const MAKING_PREFIX = 'zukhruf_making_';

/** The LIKE pattern of the names that start with `prefix`, whose underscores match only themselves. */
const startingWith = (prefix: string) =>
  `N'${prefix.replaceAll('_', '\\_')}%' ESCAPE '\\'`;

/**
 * The errors of a rename that lost the take of a database of the stock to
 * another session: 911, the database no longer has the name; 1205, the
 * rename was the victim of a deadlock with the rename that won; and 5030,
 * another session is in the database, which a rename meets at once. A test
 * must not get a database that another session uses, so the take tries the
 * next database (ADR 0052).
 */
const LOST_TAKE = new Set([911, 1205, 5030]);

const FULL_TEXT_SEARCH_DOCKERFILE = new URL(
  'sqlserver-full-text-search.image/Dockerfile',
  import.meta.url,
);

/**
 * Builds the image of the server on the engine, unless the engine has it, and
 * gives its tag. The Dockerfile names its base by digest, and the tag holds
 * the hash of the Dockerfile: a new base or a new recipe gives a new tag, so
 * a new request and with it a new shared server (ADR 0051). The
 * build pulls no image (`@zukhruf/docker` ADR 0016), and an inspect is no
 * presence check: the containerd store answers it for each platform of an
 * index, also with no content of that platform (ADR 0027). So each build
 * pulls its base first; a digest names one image, so no pull moves it.
 */
async function serverImage(
  testbed: DockerTestbed,
  cancel: CancelOptions,
): Promise<string> {
  const dockerfile = await readFile(FULL_TEXT_SEARCH_DOCKERFILE, {
    encoding: 'utf8',
    ...cancel,
  });
  const base = /^FROM (\S+)$/m.exec(dockerfile)?.[1];
  if (base === undefined)
    throw new Error(`${FULL_TEXT_SEARCH_DOCKERFILE.href} has no FROM line`);
  const tag = `zukhruf-testing-sqlserver-fts:${hash('sha256', dockerfile).slice(0, 12)}`;
  await testbed.image(
    tag,
    async (client, building) => {
      await client.images.pull(base, { platform: PLATFORM, ...building });
      return client.images.build(
        { files: [{ path: 'Dockerfile', data: dockerfile }] },
        { t: tag, platform: PLATFORM, ...building },
      );
    },
    cancel,
  );
  return tag;
}

/** The server's tmpfs mount, the data directory with its databases and their logs. */
const DATA_DIRECTORY = '/var/opt/mssql';

/** The size of a new database, in MiB: 8 MB of data and 8 MB of log, copied from model (ADR 0052). */
const DATABASE_MIB = 16;

/** The smallest data directory, in MiB: the fixed 2 GiB that it had, which held 120 databases at once (ADR 0052). */
const MIN_DISK_MIB = 2048;

/**
 * The databases that the stock of a server holds: a quarter of the
 * databases that its data directory holds. The other three quarters hold the
 * databases that tests took, each with the stock database that replaced it,
 * and the system databases with tempdb, which holds the row versions of
 * READ_COMMITTED_SNAPSHOT (ADR 0052).
 */
const stockSize = (disk: number): number => Math.floor(disk / DATABASE_MIB / 4);

/** The memory of an idle server, in MiB: it used 700 MB of a 2048 MB limit and 949 MB of a 4096 MB limit (#6893). */
const BASE_MIB = 1024;

/**
 * The memory of a worker thread and the session it serves, in MiB: 900
 * sessions that each ran statements on a database of their test used 3.1 MiB
 * each, 954 workers at once (#6893).
 */
const WORKER_MIB = 4;

/**
 * The worker threads that SQL Server 2017 and later give themselves on 64 bits
 * with `max worker threads` 0, for the logical CPUs of the engine
 * (https://learn.microsoft.com/en-us/sql/database-engine/configure-windows/configure-the-max-worker-threads-server-configuration-option).
 * The container has no CPU quota (ADR 0039), and Express counts the engine's
 * CPUs here also when it schedules on 8: 960 workers on 32 CPUs (#6893).
 */
function defaultWorkers(cpus: number): number {
  if (cpus <= 4) return 512;
  return 512 + (cpus - 4) * (cpus <= 64 ? 16 : 32);
}

/**
 * The memory limit of a server, in MB: enough for each worker that SQL Server gives itself
 * on the engine's CPUs, so the workers run out before the memory does. With a
 * limit of 2048 MB or less, SQL Server halves its default workers ("for
 * machines with less than 2 GB of memory"): 256 workers at 2048 MB, 960 at
 * 2049 MB, Express and Developer alike. At 256, 60 tests of 10 connections at
 * once held every worker, and 37 of the 60 failed with "Failed to connect ...
 * in 15000ms" while their logins waited for a worker (THREADPOOL); at 4096 MB
 * all 60 passed, and 90 at once left 316 MB free (#6893).
 */
function memoryLimitMb(cpus: number): number {
  return BASE_MIB + defaultWorkers(cpus) * WORKER_MIB;
}

/**
 * The connection options of a database, which `new MssqlDataSource(config)`
 * of `@zukhruf/sql` and `new sql.ConnectionPool(config)` of mssql take as they
 * are. The server runs no TLS of its own, so the options turn encryption off.
 */
export interface SqlServerConfig {
  readonly server: string;
  readonly port: number;
  readonly user: string;
  readonly password: string;
  readonly database: string;
  readonly options: {
    readonly encrypt: false;
    readonly trustServerCertificate: true;
  };
}

/** A handle of a SQL Server database. */
export interface SqlServerDatabase extends Database {
  /**
   * The connection options of this database. The test owns each client it
   * builds from them, and closes it before the handle's disposal drops the
   * database (ADR 0052).
   */
  readonly config: SqlServerConfig;
  /**
   * Creates a login of the server for this test, with a user of the same
   * name in this database that has no permission: the test grants what it
   * needs over a connection of `config`. The signal ends each wait of the
   * call (ADR 0054).
   */
  login(cancel?: CancelOptions): Promise<SqlServerLogin>;
}

/**
 * A handle of a login that `login()` of a SQL Server database created. Its
 * disposal ends the sessions of the login, then drops its user, when the
 * database still exists, and the login: a login belongs to the server, not
 * to the database. A user that owns something in the database, such as a
 * schema, stays until the drop of the database (ADR 0054).
 */
export interface SqlServerLogin extends AsyncDisposable {
  /** The name of the login and of its user in the database. */
  readonly user: string;
  readonly password: string;
  /** The connection options of the login on the test's database, in the shape of the database's `config`. */
  readonly config: SqlServerConfig;
}

/** The prefix of the name of a login that `login()` creates. */
const LOGIN_PREFIX = 'zukhruf_login_';

/**
 * Creates the login `user` with `create`, and gives its disposal, which
 * drops it with `drop`: a login of a shared server records its undo step
 * first, which drops it when the process dies before the disposal; a login of
 * a dedicated server goes with its server.
 */
type LoginOwner = (
  user: string,
  drop: () => Promise<void>,
  create: () => Promise<void>,
  cancel: CancelOptions,
) => Promise<AsyncDisposable>;

/** The owner of a login of a dedicated server, which takes the login with it. */
const dedicatedLogin: LoginOwner = async (_user, drop, create) => {
  await create();
  return { [Symbol.asyncDispose]: drop };
};

/**
 * The lines of output that the error of a failed connection carries: the
 * end of the output, where a server that stops writes its last lines. A
 * shared server runs for hours, so its whole output is too long for an error.
 */
const OUTPUT_LINES = 100;

/**
 * The error of a connection to the server that failed after its readiness:
 * the state of the container and the last lines of its output, with the
 * error of the connection as its cause (ADR 0046). The engine removes a
 * shared server when it stops, so its state and output are gone then.
 */
async function failedConnection(
  container: Container,
  error: unknown,
  cancel: CancelOptions,
): Promise<Error> {
  const facts = await Promise.all([
    container.inspect(cancel),
    container.logs({ tail: OUTPUT_LINES, ...cancel }),
  ]).catch((reading: unknown) => {
    if (reading instanceof ContainerNotFoundError) return undefined;
    throw reading;
  });
  const failed = `A connection to container ${container.id} failed`;
  if (facts === undefined)
    return new Error(`${failed}. The engine removed the container.`, {
      cause: error,
    });
  const [{ State }, { output }] = facts;
  const state =
    State?.Status === 'exited'
      ? `exited with code ${String(State.ExitCode)}`
      : `is ${String(State?.Status)}`;
  return new Error(
    `${failed}. The container ${state}. The last lines of its output:\n${output}`,
    { cause: error },
  );
}

/** Whether `container` is gone or stopped, so it took its databases with it. */
async function ended(container: Container): Promise<boolean> {
  try {
    const { State } = await container.inspect();
    return State?.Status !== undefined && ENDED.has(State.Status);
  } catch (error) {
    if (error instanceof ContainerNotFoundError) return true;
    throw error;
  }
}

/**
 * The first error of a failed batch. SQL Server reports the cause first and
 * later errors after it (1807, then 1802 "CREATE DATABASE failed", then 5069
 * of the ALTER on a database that does not exist), and mssql rejects with the
 * last error and keeps the earlier ones in `precedingErrors`.
 */
function firstError(error: unknown): unknown {
  const causes: unknown[] =
    Error.isError(error) &&
    'precedingErrors' in error &&
    Array.isArray(error.precedingErrors)
      ? error.precedingErrors
      : [];
  const cause = causes[0];
  return Error.isError(cause) ? cause : error;
}

/**
 * SQL Server test configuration: one image on every engine, SQL Server 2025
 * CU11 by digest with Full-Text Search, run as Express (ADR 0051). It is
 * emulated on arm64: Microsoft builds it only for amd64. It holds the
 * `sqlcmd` that the undo steps need.
 */
export class SqlServer {
  readonly #docker: DockerTestbed;
  readonly #options;
  /** The resources of this instance's servers, from the engine once: the memory limit from its CPUs, the data directory from its memory. */
  readonly #resources = pMemoize(async () => {
    const { NCPU = 0 } = await (await this.#docker.client()).info();
    return {
      memoryLimitMb: memoryLimitMb(NCPU),
      diskMib: dataMebibytes(await engineShare(this.#docker), MIN_DISK_MIB),
    };
  });

  constructor({
    environment,
    password = 'StrongP@ssw0rd123!',
    database = 'testdb',
    labels,
  }: SqlServerOptions) {
    this.#docker = new DockerTestbed({ environment });
    this.#options = { password, database, labels };
  }

  /**
   * Why the engine that `environment` selects cannot run SQL Server natively:
   * the engine's architecture and the image's platform, or `false` when the
   * engine runs amd64 itself. A test passes it as its `skip` option, for a
   * claim that holds only where amd64 is native: Microsoft does not support
   * SQL Server under emulation, and SQL Server 2025 crashes at start about once
   * in 41 starts on an arm64 Mac (#5469).
   */
  static async emulation({
    environment,
  }: DockerTestbedOptions): Promise<string | false> {
    const docker = await new DockerTestbed({ environment }).client();
    const { Architecture } = await docker.info();
    if (NATIVE_ARCHITECTURES.has(Architecture ?? '')) return false;
    return `the engine runs ${String(Architecture)} and emulates the ${PLATFORM} of SQL Server, which Microsoft does not support`;
  }

  /**
   * Takes an isolated database of the shared server from its stock,
   * or creates one when the stock is empty, and then refills the stock in the
   * background (ADR 0052). The signal ends each wait of the call.
   */
  async database(cancel: CancelOptions = {}): Promise<SqlServerDatabase> {
    const image = await serverImage(this.#docker, cancel);
    const container = await this.#docker.reuse(
      ...(await this.#request(image, cancel)),
    );
    const { diskMib } = await this.#resources();
    const master = await this.#master(container, cancel);
    let database;
    try {
      database = await createSharedDatabase(
        this.#docker,
        sqlserver,
        container.container,
        (name) => this.#dispose(container, sqlserver.drop(name)),
        (name) => this.#take(master, name, cancel.signal),
        cancel,
      );
    } catch (error) {
      await master.close();
      throw error;
    }
    const restocking = this.#restock(master, stockSize(diskMib));
    const { name } = database;
    return this.#handle(
      container,
      image,
      name,
      async () => {
        await restocking.stop();
        await database.drop();
      },
      (user, drop, create, loginCancel) =>
        createRecordedLogin(
          this.#docker,
          container.container,
          name,
          user,
          drop,
          create,
          loginCancel,
        ),
    );
  }

  /** Start a dedicated server; the returned handle owns its container. The signal ends each wait of the call. */
  async start(cancel: CancelOptions = {}): Promise<SqlServerDatabase> {
    const { database } = this.#options;
    const image = await serverImage(this.#docker, cancel);
    const container = await this.#docker.serve(
      ...(await this.#request(image, cancel)),
    );
    try {
      const master = await this.#master(container, cancel);
      try {
        await this.#create(master, database, cancel.signal);
      } finally {
        await master.close();
      }
      return this.#handle(
        container,
        image,
        database,
        () => container.cleanup(),
        dedicatedLogin,
      );
    } catch (error) {
      await container.cleanup();
      throw error;
    }
  }

  #server({ host, port }: ServiceContainer): SqlServerServer {
    return { host, port, password: this.#options.password };
  }

  #connectionString(container: ServiceContainer, database: string): string {
    return connectionString(this.#server(container), database);
  }

  #config({ host, port }: ServiceContainer, database: string): SqlServerConfig {
    return {
      server: host,
      port,
      user: 'sa',
      password: this.#options.password,
      database,
      options: { encrypt: false, trustServerCertificate: true },
    };
  }

  /**
   * A pool of sa on master with no request time limit: a statement on it
   * waits as long as its caller does, such as a CREATE DATABASE for the lock
   * of the creates, and a caller with a signal cancels it at the abort with
   * `cancellableQuery` (ADR 0045). mssql emits `error` where it also rejects
   * the call that failed with the same error
   * (mssql/lib/base/connection-pool.js:418-421,
   * lib/tedious/connection-pool.js:108-114); with no listener the process
   * ends, also for the refill that no call awaits.
   */
  #masterPool(container: ServiceContainer): sql.ConnectionPool {
    const pool = new sql.ConnectionPool({
      ...this.#config(container, 'master'),
      requestTimeout: 0,
    });
    pool.on('error', () => {});
    return pool;
  }

  /**
   * A connected pool of master. A connect that fails rejects with the state
   * and the output of the container (ADR 0046).
   */
  async #master(
    container: ServiceContainer,
    cancel: CancelOptions,
  ): Promise<sql.ConnectionPool> {
    const { signal } = cancel;
    signal?.throwIfAborted();
    const pool = this.#masterPool(container);
    try {
      return await pool.connect();
    } catch (error) {
      signal?.throwIfAborted();
      throw await failedConnection(container.container, error, cancel);
    }
  }

  /**
   * Answers when the server runs a statement. A login that the server refuses
   * (mssql's `ELOGIN`) is tried again every 250 ms until the server takes it,
   * up to the startup time limit, which aborts `signal`: on a loaded runner
   * SQL Server 2022 refused sa (18456, state 7, "An error occurred while
   * evaluating the password") 120 ms after `Recovery is complete`, and no line
   * of its log marks when it takes the login (#7358). Any other failure
   * rejects at once. A server that has no full-text component fails: its
   * image lacks it.
   */
  #ping(
    container: ServiceContainer,
    image: string,
    signal: AbortSignal,
  ): Promise<void> {
    return retryUntilReady(() => this.#query(container, image, signal), {
      maxRetryTime: Number.POSITIVE_INFINITY,
      signal,
      shouldRetry: ({ error }) =>
        error instanceof sql.ConnectionError && error.code === 'ELOGIN',
    });
  }

  /**
   * One login to master and the statements of `#ping`. A new database takes
   * READ_COMMITTED_SNAPSHOT and ALLOW_SNAPSHOT_ISOLATION from model, so the
   * first readiness of a server turns both on in model, before any process
   * creates a database in it. The ALTER runs under the lock of the creates:
   * a CREATE of another process locks model, and an ALTER that meets it
   * fails with 5069. A readiness takes the lock only while model lacks an
   * option, and checks again under it: once model has both, a readiness
   * never waits behind a CREATE that waits for model (ADR 0052). Each
   * statement waits until the readiness's own limit, which aborts `signal`
   * and cancels it: mssql's default of 15 s failed a readiness on a loaded
   * server with its `ETIMEOUT` (#7826).
   */
  async #query(
    container: ServiceContainer,
    image: string,
    signal: AbortSignal,
  ): Promise<void> {
    const pool = this.#masterPool(container);
    try {
      await pool.connect();
      signal.throwIfAborted();
      await cancellableQuery(pool, 'SELECT 1', signal);
      const { recordset } = await cancellableQuery<{
        installed: number | null;
      }>(
        pool,
        "SELECT FULLTEXTSERVICEPROPERTY('IsFullTextInstalled') AS installed",
        signal,
      );
      if (recordset[0]?.installed !== 1)
        throw new Error(
          `The server of the image ${image} has no Full-Text Search: FULLTEXTSERVICEPROPERTY('IsFullTextInstalled') is ${String(recordset[0]?.installed)}`,
        );
      const modelLacksSnapshots =
        "EXISTS (SELECT 1 FROM sys.databases WHERE name = N'model' AND (is_read_committed_snapshot_on = 0 OR snapshot_isolation_state = 0))";
      await cancellableQuery(
        pool,
        `IF ${modelLacksSnapshots}
BEGIN
${createLockedBatch(`IF ${modelLacksSnapshots}
BEGIN
  ALTER DATABASE model SET READ_COMMITTED_SNAPSHOT ON;
  ALTER DATABASE model SET ALLOW_SNAPSHOT_ISOLATION ON;
END`)}
END`,
        signal,
      );
    } finally {
      await pool.close();
    }
  }

  /**
   * Gives a database of the stock the name `database`: it renames the oldest
   * database of the stock, and tries the next one when another session took
   * it first or is in it. A rename needs no lock but the database's own and
   * runs in about 2 ms, also while a CREATE holds model. With the stock empty,
   * it creates the database (ADR 0052).
   */
  async #take(
    master: sql.ConnectionPool,
    database: string,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    signal?.throwIfAborted();
    const { recordset } = await master.request().query<{
      name: string;
    }>(`SELECT name FROM sys.databases WHERE name LIKE ${startingWith(STOCK_PREFIX)} ORDER BY create_date, name`);
    for (const { name } of recordset) {
      signal?.throwIfAborted();
      try {
        await master
          .request()
          .query(`ALTER DATABASE [${name}] MODIFY NAME = [${database}]`);
        return;
      } catch (error) {
        if (
          error instanceof sql.RequestError &&
          error.number !== undefined &&
          LOST_TAKE.has(error.number)
        )
          continue;
        throw error;
      }
    }
    await this.#create(master, database, signal);
  }

  /**
   * SQL Server copies model into a new database under an exclusive lock on
   * model, and a CREATE DATABASE that waits about 20 s for that lock fails
   * with error 1807. So the creates of a server wait for each other on an
   * application lock in master, which has no time limit, and one at a time
   * waits for model (ADR 0044). A CREATE that fails leaves the release to
   * the end of the session, and the call rejects with the first error of the
   * batch. An abort cancels the batch, also its wait for the lock, and the
   * call rejects with its reason. Express creates each database with
   * AUTO_CLOSE on, whatever model says: the database then shuts down when its
   * last connection closes, and the next login waits for its start and
   * recovery, seconds on a loaded runner (#7143). So the create turns
   * AUTO_CLOSE off.
   */
  async #create(
    master: sql.ConnectionPool,
    database: string,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    signal?.throwIfAborted();
    try {
      await cancellableQuery(
        master,
        createLockedBatch(`IF DB_ID(N'${database}') IS NULL CREATE DATABASE [${database}];
ALTER DATABASE [${database}] SET AUTO_CLOSE OFF;`),
        signal,
      );
    } catch (error) {
      signal?.throwIfAborted();
      throw firstError(error);
    }
  }

  /**
   * Refills the stock of the server of `master` in the background, then
   * closes `master`. The test does not wait for it: a refill that fails ends
   * with a process warning, and the next take refills the stock, or creates
   * its database when the stock is empty (ADR 0052). `stop()` ends the refill
   * after the database it makes now and closes `master`, so the disposal of
   * the handle leaves no connection that keeps the process alive.
   */
  #restock(
    master: sql.ConnectionPool,
    size: number,
  ): { stop(): Promise<void> } {
    const stopping = new AbortController();
    const refilling = this.#refill(master, size, stopping.signal).catch(
      (error: unknown) => {
        process.emitWarning(
          'A refill of the stock of SQL Server test databases failed, so the next take refills it.',
          {
            type: 'ZukhrufTestingWarning',
            code: 'ZUKHRUF_TESTING_SQLSERVER_STOCK_REFILL',
            detail: String(error),
          },
        );
      },
    );
    return {
      async stop() {
        stopping.abort();
        await refilling;
      },
    };
  }

  /** Makes databases of the stock one at a time until it holds `size` or `signal` aborts, then closes `master`. */
  async #refill(
    master: sql.ConnectionPool,
    size: number,
    signal: AbortSignal,
  ): Promise<void> {
    try {
      let made = true;
      while (made && !signal.aborted)
        made = await this.#makeStock(master, size);
    } finally {
      await master.close();
    }
  }

  /**
   * Makes one database of the stock under the lock of the creates, when the
   * stock holds fewer than `size`, and answers whether it made one. The
   * database takes the stock's name only once AUTO_CLOSE is off, so a take
   * never gets a database that shuts down. A process that ended during a make
   * left a database of the making prefix; no make runs beside the one that
   * holds the lock, so the make drops it first.
   */
  async #makeStock(master: sql.ConnectionPool, size: number): Promise<boolean> {
    const id = randomUUID().replaceAll('-', '');
    const making = `${MAKING_PREFIX}${id}`;
    const { recordset } = await master.request().query<{ made: boolean }>(
      `${createLockedBatch(`DECLARE @leftover sysname, @drop nvarchar(300);
WHILE 1 = 1
BEGIN
  SET @leftover = NULL;
  SELECT TOP (1) @leftover = name FROM sys.databases WHERE name LIKE ${startingWith(MAKING_PREFIX)};
  IF @leftover IS NULL BREAK;
  SET @drop = N'DROP DATABASE ' + QUOTENAME(@leftover);
  EXEC (@drop);
END;
DECLARE @made bit = 0;
IF (SELECT COUNT(*) FROM sys.databases WHERE name LIKE ${startingWith(STOCK_PREFIX)}) < ${size}
BEGIN
  CREATE DATABASE [${making}];
  ALTER DATABASE [${making}] SET AUTO_CLOSE OFF;
  ALTER DATABASE [${making}] MODIFY NAME = [${STOCK_PREFIX}${id}];
  SET @made = 1;
END;`)}
SELECT @made AS made;`,
    );
    return recordset[0]?.made === true;
  }

  /**
   * Runs the `statements` of a disposal on master through mssql: the drop of
   * a database, which ends the sessions in it first, or of a login. A server
   * that is gone or stopped took its databases and its logins with it, so
   * that disposal resolves; a paused server still holds them, so that
   * disposal rejects (ADR 0032). Only the undo step of a dead process drops
   * with `sqlcmd` in the server.
   */
  async #dispose(
    container: ServiceContainer,
    statements: string,
  ): Promise<void> {
    const pool = this.#masterPool(container);
    try {
      await pool.connect();
      await pool.request().query(statements);
    } catch (error) {
      if (await ended(container.container)) return;
      throw error;
    } finally {
      await pool.close();
    }
  }

  /** The body and the options of a server of `image`, for `serve()` or `reuse()`. */
  async #request(
    image: string,
    cancel: CancelOptions,
  ): Promise<[ContainerCreateRequest, ServiceOptions]> {
    const { password, labels } = this.#options;
    const { memoryLimitMb, diskMib } = await untilAborted(
      this.#resources(),
      cancel.signal,
    );
    return [
      {
        Image: image,
        Labels: { ...labels, [KIND_LABEL]: sqlserver.kind },
        Env: [
          'ACCEPT_EULA=Y',
          `MSSQL_SA_PASSWORD=${password}`,
          `MSSQL_MEMORY_LIMIT_MB=${memoryLimitMb}`,
          'MSSQL_PID=Express',
        ],
        HostConfig: {
          Tmpfs: { [DATA_DIRECTORY]: `rw,size=${diskMib}m,mode=1777` },
        },
      },
      {
        internalPort: 1433,
        // SQL Server 2025 sometimes crashes at its own start on a native
        // amd64 runner and a new container starts (#6213, ADR 0053).
        startupAttempts: 3,
        ...cancel,
        // SQL Server prints `SQL Server is now ready for client connections`
        // first, and `Recovery is complete` when its databases are up.
        wait: {
          until: async (service, ready) => {
            await forLogMessage('Recovery is complete')(service, ready);
            await this.#ping(service, image, ready);
          },
          timeout: 180_000,
        },
      },
    ];
  }

  #handle(
    container: ServiceContainer,
    image: string,
    database: string,
    release: () => Promise<void>,
    owner: LoginOwner,
  ): SqlServerDatabase {
    const config = this.#config(container, database);
    return {
      connectionString: this.#connectionString(container, database),
      config,
      image,
      user: config.user,
      password: config.password,
      database,
      containerId: container.container.id,
      host: config.server,
      port: config.port,
      login: (cancel = {}) => this.#login(container, database, owner, cancel),
      cleanup: release,
      [Symbol.asyncDispose]: release,
    };
  }

  /**
   * Creates a login with a new name and password, and its user in
   * `database`, in one transaction, so a create that fails leaves neither.
   * The login takes CHECK_POLICY = OFF: the policy of the server is not the
   * test's, and a test needs no password rule (ADR 0054). `owner` runs the
   * create and gives the disposal.
   */
  async #login(
    container: ServiceContainer,
    database: string,
    owner: LoginOwner,
    cancel: CancelOptions,
  ): Promise<SqlServerLogin> {
    const user = `${LOGIN_PREFIX}${randomUUID().replaceAll('-', '')}`;
    const password = randomUUID();
    const owned = await owner(
      user,
      () => this.#dispose(container, dropLogin(user, database)),
      () => this.#createLogin(container, database, user, password, cancel),
      cancel,
    );
    return {
      user,
      password,
      config: { ...this.#config(container, database), user, password },
      [Symbol.asyncDispose]: () => owned[Symbol.asyncDispose](),
    };
  }

  /** Runs CREATE LOGIN and CREATE USER in one transaction on master. The signal cancels the batch (ADR 0045). */
  async #createLogin(
    container: ServiceContainer,
    database: string,
    user: string,
    password: string,
    cancel: CancelOptions,
  ): Promise<void> {
    const { signal } = cancel;
    const master = await this.#master(container, cancel);
    try {
      await cancellableQuery(
        master,
        `SET XACT_ABORT ON;
BEGIN TRANSACTION;
CREATE LOGIN [${user}] WITH PASSWORD = N'${password}', CHECK_POLICY = OFF;
EXEC (N'USE [${database}]; CREATE USER [${user}] FOR LOGIN [${user}];');
COMMIT TRANSACTION;`,
        signal,
      );
    } catch (error) {
      signal?.throwIfAborted();
      throw error;
    } finally {
      await master.close();
    }
  }
}
