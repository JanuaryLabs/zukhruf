import pMemoize from 'p-memoize';

import { untilAborted } from '@zukhruf/async';
import type { CancelOptions } from '@zukhruf/docker';

import { readRun } from '../docker/run-records.ts';
import type { ServiceContainer } from '../docker/service-container.ts';
import { DockerTestbed, RESOURCES } from '../docker/testbed.ts';
import { forLogMessage } from '../docker/wait-strategy.ts';
import { KIND_LABEL } from './collector.ts';
import {
  type SharedDatabase,
  createSharedDatabase,
} from './database-record.ts';
import type { Database, DatabaseOptions } from './database.ts';
import { engineShare } from './engine-share.ts';
import { type MysqlFamilyCollector, user } from './mysql-family-collector.ts';
import { type OwnedPool, OwnedPools } from './owned-pools.ts';
import { succeeded } from './succeeded.ts';

/** The server's tmpfs mount, the data directory with its InnoDB files and binary logs. */
const DATA_DIRECTORY = '/var/lib/mysql';

/** The smallest data directory, in MiB: the fixed size it had before #6893. */
const MIN_DATA_MIB = 512;

/**
 * The memory that the server's limit holds for each connection: the buffers
 * of a thread, rounded up. MariaDB 12.3 gives each thread a stack of 292 KiB
 * and, when its statements need them, a sort buffer of 2 MiB, a join buffer
 * of 256 KiB, read buffers of 128 and 256 KiB, a net buffer of 16 KiB and a
 * binary log cache of 32 KiB: 2.9 MiB. MySQL 9.7 has a 1 MiB stack and a
 * 256 KiB sort buffer: 1.9 MiB (@@ variables of mariadb:lts and mysql:lts;
 * https://dev.mysql.com/doc/refman/9.4/en/memory-use.html). Under 600
 * connections at once, a connection used 0.45 MiB of anon memory on MariaDB
 * and 1.1 MiB on MySQL (#6893).
 */
const CONNECTION_BYTES = 4 * 2 ** 20;

/** The default max_connections of MySQL and MariaDB, the fewest a server gets. */
const MIN_CONNECTIONS = 151;

/** The mounts, the flags and the memory limit of a server. */
interface ServerResources {
  mounts: Record<string, string>;
  flags: string[];
  memory: number;
}

/**
 * The resources of a server, from the engine's share: Postgres's rule (ADR
 * 0037, ADR 0042). Each test of a file that runs at once opens its own pool,
 * so 30 tests of the semaphore contract met "Too many connections" (1040) at
 * 151 (#6893). The data directory grows with them: 60 tests of 10 connections
 * that each made a table filled the 512 MiB tmpfs, and MySQL stopped itself on
 * "Error writing file 'binlog' (errno: 28 - No space left on device)", since
 * its binlog_error_action is ABORT_SERVER. The pages of a tmpfs count in the
 * container's memory limit, so the limit is the testbed's default plus the disk
 * and the memory of the connections: a full server is then "Too many
 * connections", never an OOM kill.
 */
function serverResources(share: number): ServerResources {
  const mebibytes = Math.max(MIN_DATA_MIB, Math.floor(share / 2 ** 20));
  const connections = Math.max(
    MIN_CONNECTIONS,
    Math.floor(share / CONNECTION_BYTES),
  );
  return {
    mounts: { [DATA_DIRECTORY]: `rw,size=${mebibytes}m` },
    flags: [`--max-connections=${connections}`],
    memory:
      RESOURCES.Memory + mebibytes * 2 ** 20 + connections * CONNECTION_BYTES,
  };
}

/** A handle of a database of the MySQL family that owns the pools it gives. */
export interface MysqlFamilyDatabase<Pool, PoolOptions> extends Database {
  query: (sql: string) => Promise<Record<string, string | null>[]>;
  /** A pool of this database; the disposal of the handle ends it before the drop. */
  pool(options?: PoolOptions): Pool;
}

/** The server of a handle; the options of a pool can route it through a proxy. */
export interface PoolServer {
  host: string;
  port: number;
}

/** The database and the user of a handle, which the options of a pool cannot change. */
export interface PoolAccount {
  database: string;
  user: string;
  password: string;
}

/**
 * A template method for servers that speak MySQL's protocol and client flags:
 * acquisitions, readiness, queries, the batch parser and the order of the
 * disposal stay the same. A subclass names its collector (its kind and the
 * client in its image), the connection string's scheme, the environment and
 * the pool of its driver, and passes its default image to this constructor.
 */
export abstract class MysqlFamilyServer<Pool, PoolOptions> {
  readonly #docker: DockerTestbed;
  readonly #runId: string | undefined;
  readonly #options;
  /** The resources of this instance's servers, from the engine once. */
  readonly #resources = pMemoize(async () =>
    serverResources(await engineShare(this.#docker)),
  );

  protected abstract readonly collector: MysqlFamilyCollector;
  protected abstract readonly scheme: string;
  protected abstract environment(
    password: string,
    database: string,
  ): Record<string, string>;
  /**
   * A pool of the driver, which its owner ends with `end`. The options
   * override the server, and the account overrides the options.
   */
  protected abstract ownedPool(
    server: PoolServer,
    options: PoolOptions | undefined,
    account: PoolAccount,
  ): OwnedPool<Pool>;

  constructor({
    environment,
    image,
    password = 'testpassword',
    database = 'app',
    labels,
  }: DatabaseOptions & { image: string }) {
    this.#docker = new DockerTestbed({ environment });
    this.#runId = readRun(environment)?.id;
    this.#options = { image, password, database, labels };
  }

  /** Create an isolated database on the persistent shared server. The signal ends each wait of the call. */
  async database(
    cancel: CancelOptions = {},
  ): Promise<MysqlFamilyDatabase<Pool, PoolOptions>> {
    const container = await this.#acquire('app', 'reuse', cancel);
    let database: SharedDatabase;
    try {
      database = await createSharedDatabase(
        this.#docker,
        this.#runId,
        this.collector,
        container.container,
        this.#options.password,
        (name) => this.#sql(container, `CREATE DATABASE \`${name}\``, cancel),
        cancel,
      );
    } catch (error) {
      await container.disconnect();
      throw error;
    }
    return this.#handle(container, database.name, async () => {
      await database.drop();
      await container.disconnect();
    });
  }

  /** Start a dedicated server; the returned handle owns its container. The signal ends each wait of the call. */
  async start(
    cancel: CancelOptions = {},
  ): Promise<MysqlFamilyDatabase<Pool, PoolOptions>> {
    const { database } = this.#options;
    const container = await this.#acquire(database, 'serve', cancel);
    return this.#handle(container, database, () => container.cleanup());
  }

  #sql(
    container: ServiceContainer,
    sql: string,
    cancel: CancelOptions,
  ): Promise<string> {
    const { password } = this.#options;
    return succeeded(
      container.container,
      [this.collector.client, `-u${user}`, `-p${password}`, '--execute', sql],
      cancel,
    );
  }

  async #query(
    container: ServiceContainer,
    database: string,
    sql: string,
  ): Promise<Record<string, string | null>[]> {
    const { password } = this.#options;
    const stdout = await succeeded(container.container, [
      this.collector.client,
      `-u${user}`,
      `-p${password}`,
      '--database',
      database,
      '--batch',
      '--raw',
      '--execute',
      sql,
    ]);
    return this.#parseBatch(stdout);
  }

  #parseBatch(stdout: string): Record<string, string | null>[] {
    const [headerLine, ...rows] = stdout.trimEnd().split('\n').filter(Boolean);
    if (headerLine === undefined) return [];
    const headers = headerLine.split('\t');
    return rows.map((line) => {
      const values = line.split('\t');
      return Object.fromEntries(
        headers.map((header, index) => {
          const value = values[index];
          return [
            header,
            value === undefined || value === 'NULL' ? null : value,
          ];
        }),
      );
    });
  }

  async #acquire(
    database: string,
    mode: 'serve' | 'reuse',
    cancel: CancelOptions,
  ): Promise<ServiceContainer> {
    const { image, password, labels } = this.#options;
    const { mounts, flags, memory } = await untilAborted(
      this.#resources(),
      cancel.signal,
    );
    return this.#docker[mode](
      {
        Image: image,
        Labels: { ...labels, [KIND_LABEL]: this.collector.kind },
        Env: Object.entries(this.environment(password, database)).map(
          ([key, value]) => `${key}=${value}`,
        ),
        Cmd: flags,
        HostConfig: {
          Tmpfs: mounts,
          Memory: memory,
          MemorySwappiness: 0,
        },
      },
      {
        internalPort: 3306,
        ...cancel,
        // The final server prints its port on its ready line, MySQL on the
        // line `ready for connections` and MariaDB on the `Version:` line
        // after it. The entrypoint's temporary initialization server prints
        // `port: 0`, and MySQL's X Plugin `port: 33060`: the two spaces after
        // 3306 tell them apart.
        wait: { until: forLogMessage('port: 3306  '), timeout: 90_000 },
      },
    );
  }

  #handle(
    container: ServiceContainer,
    database: string,
    release: () => Promise<void>,
  ): MysqlFamilyDatabase<Pool, PoolOptions> {
    const { image, password } = this.#options;
    const { host, port } = container;
    const pools = new OwnedPools<Pool>('connection');
    const cleanup = () => pools.dispose(release);
    return {
      connectionString: `${this.scheme}://${user}:${password}@${host}:${port}/${database}`,
      image,
      user,
      password,
      database,
      containerId: container.container.id,
      host,
      port,
      query: (sql) => this.#query(container, database, sql),
      pool: (options) =>
        pools.add(() =>
          this.ownedPool({ host, port }, options, { database, user, password }),
        ),
      cleanup,
      [Symbol.asyncDispose]: cleanup,
    };
  }
}
