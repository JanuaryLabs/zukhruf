import { hash } from 'node:crypto';
import { addAbortListener, once } from 'node:events';
import { readFile } from 'node:fs/promises';

import sql from 'mssql';
import pMemoize from 'p-memoize';

import { untilAborted } from '@zukhruf/async';
import {
  type CancelOptions,
  type Container,
  ContainerNotFoundError,
  type EngineApi,
  ImageNotFoundError,
} from '@zukhruf/docker';

import { retryUntilReady } from '../async/retry-until-ready.ts';
import { readRunId } from '../docker/run-records.ts';
import type { ServiceContainer } from '../docker/service-container.ts';
import {
  DockerTestbed,
  type DockerTestbedOptions,
  type ServiceOptions,
  type SharedDocker,
} from '../docker/testbed.ts';
import { forLogMessage } from '../docker/wait-strategy.ts';
import { KIND_LABEL } from './collector.ts';
import { createSharedDatabase } from './database-record.ts';
import type { Database, DatabaseOptions } from './database.ts';
import { type OwnedPool, OwnedPools } from './owned-pools.ts';
import {
  type SqlServerServer,
  connectionString,
  sqlserver,
} from './sqlserver-collector.ts';

export type { Database, DatabaseOptions } from './database.ts';

export const SQL_SERVER_FULL_IMAGE =
  'mcr.microsoft.com/mssql/server:2022-latest';

export interface SqlServerOptions extends DatabaseOptions {
  /**
   * Runs SQL Server with Full-Text Search: an image that the fixture builds
   * on the engine from `image`, once for each version of the server (ADR 0027).
   */
  fullTextSearch?: boolean;
}

/** Microsoft builds SQL Server for amd64 only, and the Dockerfile installs an amd64 package. */
const PLATFORM = 'linux/amd64';

/** The architectures that an engine reports in its `Architecture` when it runs amd64 natively. */
const NATIVE_ARCHITECTURES = new Set(['x86_64', 'amd64']);

/** The application lock in master that each CREATE DATABASE of a server takes first. */
const CREATE_DATABASE_LOCK = '@zukhruf/testing CREATE DATABASE';

/** The label of Microsoft's image that holds the version of its server. */
const VERSION_LABEL = 'com.microsoft.version';

/** The repository of packages.microsoft.com for each major version of the server. */
const REPOSITORIES = new Map([
  ['16', 'mssql-server-2022'],
  ['17', 'mssql-server-2025'],
]);

const FULL_TEXT_SEARCH_DOCKERFILE = new URL(
  'sqlserver-full-text-search.Dockerfile',
  import.meta.url,
);

/**
 * Builds the image with Full-Text Search from `base` on the engine, unless
 * the engine has it, and gives its tag. The tag holds the version of the
 * server and the hash of the Dockerfile, so a new base or a new Dockerfile
 * gives a new image.
 */
async function fullTextSearchImage(
  testbed: DockerTestbed,
  base: string,
  cancel: CancelOptions,
): Promise<string> {
  const docker = await testbed.client(cancel);
  const dockerfile = await readFile(FULL_TEXT_SEARCH_DOCKERFILE, {
    encoding: 'utf8',
    ...cancel,
  });
  const version = (await pulledBase(docker, base, cancel)).Config?.Labels?.[
    VERSION_LABEL
  ];
  if (version === undefined)
    throw new Error(
      `The image ${base} has no label ${VERSION_LABEL}, so the fixture cannot find its mssql-server-fts package`,
    );
  const repository = REPOSITORIES.get(version.split('.')[0] ?? '');
  if (repository === undefined)
    throw new Error(
      `The image ${base} runs SQL Server ${version}: Full-Text Search is built only for 16 (2022) and 17 (2025)`,
    );
  const tag = `zukhruf-testing-sqlserver-fts:${version}-${hash('sha256', dockerfile).slice(0, 12)}`;
  await testbed.image(
    tag,
    (client, building) =>
      client.images.build(
        { files: [{ path: 'Dockerfile', data: dockerfile }] },
        {
          t: tag,
          buildargs: {
            BASE: base,
            SERVER_VERSION: version,
            REPOSITORY: repository,
          },
          platform: PLATFORM,
          ...building,
        },
      ),
    cancel,
  );
  return tag;
}

/**
 * The base image that the build uses, pulled first also when the engine has
 * an image of that name: a tag in a registry moves to a new server, and the
 * built tag must hold the label of that server, not of the stale local one.
 * The build pulls no image (`@zukhruf/docker` ADR 0016), and an inspect is
 * no presence check: the containerd store answers it for each platform of an
 * index, also with no content of that platform (ADR 0027).
 */
async function pulledBase(
  docker: SharedDocker,
  base: string,
  cancel: CancelOptions,
) {
  await docker.images
    .pull(base, { platform: PLATFORM, ...cancel })
    .catch((error: unknown) => {
      // A base built on this engine is in no registry: the build uses it.
      if (!(error instanceof ImageNotFoundError)) throw error;
    });
  const image = await docker.images.inspect(base, cancel);
  if (image === undefined)
    throw new Error(`The engine has no image ${base} after its pull`);
  return image;
}

/** The server's tmpfs mount, the data directory with its databases and their logs. */
const DATA_DIRECTORY = '/var/opt/mssql';

/** The size of the data directory: a database the fixture creates takes about 17 MB of it (#6893). */
const DISK_BYTES = 2 * 1024 ** 3;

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
 * The options of a pool of a handle: the handle names the database and the
 * user. The options name the rest, also the server and the port, so a test
 * can route a pool through a proxy.
 */
export type SqlServerPoolOptions = Omit<
  sql.config,
  | 'server'
  | 'database'
  | 'user'
  | 'password'
  | 'domain'
  | 'authentication'
  | 'options'
> & {
  server?: string;
  options?: Omit<sql.IOptions, 'database'>;
};

/** A handle of a SQL Server database that owns the pools it gives. */
export interface SqlServerDatabase extends Database {
  /**
   * A connected pool of this database; the disposal of the handle closes it
   * before the drop. It resolves once the pool is connected: mssql makes the
   * tarn pool, whose events the disposal reads, only in `connect()`.
   */
  pool(options?: SqlServerPoolOptions): Promise<sql.ConnectionPool>;
}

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
      ? `exited with code ${State.ExitCode}`
      : `is ${State?.Status}`;
  return new Error(
    `${failed}. The container ${state}. The last lines of its output:\n${output}`,
    { cause: error },
  );
}

/** A tedious connection of a pool, as tarn gives it. */
type PoolConnection = Parameters<sql.ConnectionPool['pool']['release']>[0];

/**
 * Closes the pool fully, and resolves with the number of connections that it
 * closed while they were checked out. `close()` resolves once each idle
 * connection's socket has closed (tedious `end`), but it waits for a
 * checked-out connection with no limit; so each of those is closed first and
 * given back to tarn. tarn counts a connection as used while mssql validates
 * it, and reports it (`acquireSuccess`) only after that, so a connection that
 * tarn gives out during the disposal is closed when tarn reports it.
 * `close()` can run again after the test closed the pool: it joins a close
 * that is running, and resolves at once after one.
 */
function owned(config: sql.config): OwnedPool<Promise<sql.ConnectionPool>> {
  const pool = new sql.ConnectionPool(config);
  const ending = new AbortController();
  const checkedOut = new Set<PoolConnection>();
  const forced: Promise<void>[] = [];
  const forceClose = (
    tarn: sql.ConnectionPool['pool'],
    connection: PoolConnection,
  ) =>
    forced.push(
      (async () => {
        // tedious emits `end` once, when it closes the connection.
        if (!connection.closed) {
          const ended = once(connection, 'end');
          connection.close();
          await ended;
        }
        tarn.release(connection);
      })(),
    );
  const connected = pool.connect().then(() => {
    const tarn = pool.pool;
    tarn.on('acquireSuccess', (_id, connection) => {
      if (ending.signal.aborted) forceClose(tarn, connection);
      else checkedOut.add(connection);
    });
    tarn.on('release', (connection) => checkedOut.delete(connection));
    return tarn;
  });
  return {
    pool: connected.then(() => pool),
    async end() {
      const tarn = await connected.catch(() => undefined);
      // A pool that did not connect has no connection to close.
      if (tarn === undefined) return 0;
      ending.abort();
      for (const connection of [...checkedOut]) forceClose(tarn, connection);
      await pool.close();
      await Promise.all(forced);
      return forced.length;
    },
  };
}

/**
 * SQL Server test configuration. The full image is the default on every
 * engine, emulated on arm64: Microsoft builds it only for amd64, and it holds
 * the `sqlcmd` that an exec needs.
 */
export class SqlServer {
  readonly #docker: DockerTestbed;
  readonly #runId: string;
  readonly #options;
  /** The memory limit of this instance's servers, from the engine's CPUs once. */
  readonly #memoryLimitMb = pMemoize(async () => {
    const { NCPU = 0 } = await (await this.#docker.client()).info();
    return memoryLimitMb(NCPU);
  });

  constructor({
    environment,
    image = SQL_SERVER_FULL_IMAGE,
    password = 'StrongP@ssw0rd123!',
    database = 'testdb',
    labels,
    fullTextSearch = false,
  }: SqlServerOptions) {
    this.#docker = new DockerTestbed({ environment });
    this.#runId = readRunId(environment);
    this.#options = { image, password, database, labels, fullTextSearch };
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
    return `the engine runs ${Architecture} and emulates the ${PLATFORM} of SQL Server, which Microsoft does not support`;
  }

  /** Create an isolated database on the persistent shared server. The signal ends each wait of the call. */
  async database(cancel: CancelOptions = {}): Promise<SqlServerDatabase> {
    const image = await this.#image(cancel);
    const container = await this.#docker.reuse(
      ...(await this.#request(image, cancel)),
    );
    const database = await createSharedDatabase(
      this.#docker,
      this.#runId,
      sqlserver,
      container.container,
      this.#options.password,
      (name) => this.#createDatabase(container, name, cancel),
      cancel,
    );
    return this.#handle(container, image, database.name, () => database.drop());
  }

  /** Start a dedicated server; the returned handle owns its container. The signal ends each wait of the call. */
  async start(cancel: CancelOptions = {}): Promise<SqlServerDatabase> {
    const { database } = this.#options;
    const image = await this.#image(cancel);
    const container = await this.#docker.serve(
      ...(await this.#request(image, cancel)),
    );
    try {
      await this.#createDatabase(container, database, cancel);
      return this.#handle(container, image, database, () =>
        container.cleanup(),
      );
    } catch (error) {
      await container.cleanup();
      throw error;
    }
  }

  /** The image of the server: the `image` option, or the image with Full-Text Search built from it. */
  #image(cancel: CancelOptions): Promise<string> {
    const { image, fullTextSearch } = this.#options;
    if (!fullTextSearch) return Promise.resolve(image);
    return fullTextSearchImage(this.#docker, image, cancel);
  }

  #server({ host, port }: ServiceContainer): SqlServerServer {
    return { host, port, password: this.#options.password };
  }

  #connectionString(container: ServiceContainer, database: string): string {
    return connectionString(this.#server(container), database);
  }

  /**
   * Answers when the server runs a statement. A login that the server refuses
   * (mssql's `ELOGIN`) is tried again every 250 ms until the server takes it,
   * up to the startup time limit, which aborts `signal`: on a loaded runner
   * SQL Server 2022 refused sa (18456, state 7, "An error occurred while
   * evaluating the password") 120 ms after `Recovery is complete`, and no line
   * of its log marks when it takes the login (#7358). Any other failure
   * rejects at once. With Full-Text Search, a server that has no full-text
   * component fails: its image lacks it.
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

  /** One login to master and the statements of `#ping`. */
  async #query(
    container: ServiceContainer,
    image: string,
    signal: AbortSignal,
  ): Promise<void> {
    const pool = new sql.ConnectionPool(
      this.#connectionString(container, 'master'),
    );
    try {
      await pool.connect();
      signal.throwIfAborted();
      await pool.request().query('SELECT 1');
      if (!this.#options.fullTextSearch) return;
      const { recordset } = await pool
        .request()
        .query<{ installed: number | null }>(
          "SELECT FULLTEXTSERVICEPROPERTY('IsFullTextInstalled') AS installed",
        );
      if (recordset[0]?.installed !== 1)
        throw new Error(
          `The server of the image ${image} has no Full-Text Search: FULLTEXTSERVICEPROPERTY('IsFullTextInstalled') is ${String(recordset[0]?.installed)}`,
        );
    } finally {
      await pool.close();
    }
  }

  /**
   * SQL Server copies model into a new database under an exclusive lock on
   * model, and a CREATE DATABASE that waits about 20 s for that lock fails
   * with error 1807. So the creates of a server wait for each other on an
   * application lock in master, which has no time limit, and one at a time
   * waits for model (ADR 0044). A CREATE that fails leaves the release to
   * the end of the session. SQL Server reports the cause first and later
   * errors after it (1807, then 1802 "CREATE DATABASE failed", then 5069 of
   * the ALTER on a database that does not exist), and mssql rejects with the
   * last error and keeps the earlier ones in `precedingErrors`, so the call
   * rejects with the first error of the batch. An abort cancels the batch, also its wait for
   * the lock, and the call rejects with its reason. A connect that fails
   * rejects with the state and the output of the container (ADR 0046).
   * Express creates each database with AUTO_CLOSE on, whatever model says:
   * the database then shuts down when its last connection closes, and the
   * next login waits for its start and recovery, seconds on a loaded runner
   * (#7143). So the create turns AUTO_CLOSE off.
   */
  async #createDatabase(
    container: ServiceContainer,
    database: string,
    cancel: CancelOptions,
  ): Promise<void> {
    const { signal } = cancel;
    signal?.throwIfAborted();
    const pool = new sql.ConnectionPool(
      `${this.#connectionString(container, 'master')}Request Timeout=0;`,
    );
    try {
      await pool.connect();
    } catch (error) {
      signal?.throwIfAborted();
      throw await failedConnection(container.container, error, cancel);
    }
    try {
      signal?.throwIfAborted();
      const request = pool.request();
      using _cancelling =
        signal === undefined
          ? undefined
          : addAbortListener(signal, () => request.cancel());
      await request.query(
        `DECLARE @locked int;
EXEC @locked = sys.sp_getapplock @Resource = N'${CREATE_DATABASE_LOCK}', @LockMode = 'Exclusive', @LockOwner = 'Session', @LockTimeout = -1;
IF @locked < 0 THROW 50000, 'sp_getapplock did not grant the lock of CREATE DATABASE', 1;
IF DB_ID(N'${database}') IS NULL CREATE DATABASE [${database}];
ALTER DATABASE [${database}] SET AUTO_CLOSE OFF;
EXEC sys.sp_releaseapplock @Resource = N'${CREATE_DATABASE_LOCK}', @LockOwner = 'Session';`,
      );
    } catch (error) {
      signal?.throwIfAborted();
      const [cause] =
        Error.isError(error) &&
        'precedingErrors' in error &&
        Array.isArray(error.precedingErrors)
          ? error.precedingErrors
          : [];
      throw Error.isError(cause) ? cause : error;
    } finally {
      await pool.close();
    }
  }

  /** The body and the options of a server of `image`, for `serve()` or `reuse()`. */
  async #request(
    image: string,
    cancel: CancelOptions,
  ): Promise<[EngineApi.ContainerCreateRequest, ServiceOptions]> {
    const { password, labels } = this.#options;
    const limitMb = await untilAborted(this.#memoryLimitMb(), cancel.signal);
    return [
      {
        Image: image,
        Labels: { ...labels, [KIND_LABEL]: sqlserver.kind },
        Env: [
          'ACCEPT_EULA=Y',
          `MSSQL_SA_PASSWORD=${password}`,
          `MSSQL_MEMORY_LIMIT_MB=${limitMb}`,
          'MSSQL_PID=Express',
        ],
        HostConfig: {
          Tmpfs: { [DATA_DIRECTORY]: `rw,size=${DISK_BYTES},mode=1777` },
        },
      },
      {
        internalPort: 1433,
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
  ): SqlServerDatabase {
    const { password } = this.#options;
    const { host, port } = container;
    const user = 'sa';
    const pools = new OwnedPools<Promise<sql.ConnectionPool>>('connection');
    const cleanup = () => pools.dispose(release);
    return {
      connectionString: this.#connectionString(container, database),
      image,
      user,
      password,
      database,
      containerId: container.container.id,
      host,
      port,
      // async: once the disposal started, the promise rejects.
      pool: async (options) => {
        const connected = pools.add(() =>
          owned({
            server: host,
            port,
            ...options,
            options: {
              encrypt: false,
              trustServerCertificate: true,
              ...options?.options,
              database,
            },
            database,
            user,
            password,
          }),
        );
        try {
          return await connected;
        } catch (error) {
          throw await failedConnection(container.container, error, {});
        }
      },
      cleanup,
      [Symbol.asyncDispose]: cleanup,
    };
  }
}
