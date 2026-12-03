import { addAbortListener } from 'node:events';

import pMemoize from 'p-memoize';
import pg from 'pg';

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
import { type OwnedPool, OwnedPools, disposablePool } from './owned-pools.ts';
import { postgres } from './postgres-collector.ts';
import {
  cloneTemplate,
  databaseExists,
  evictTemplates,
  isUndefinedDatabase,
  lockTemplate,
  publishTemplate,
  templateName,
} from './postgres-template.ts';
import { succeeded } from './succeeded.ts';

export type { Database, DatabaseOptions } from './database.ts';

/** The server's own tmpfs mount, the data directory with its WAL. */
const DATA_DIRECTORY = '/var/lib/postgresql';

/**
 * The smallest data directory that the fixture sizes from the engine, in MiB:
 * the fixed size it had before (#4940), for an engine with less than 4 GiB.
 */
const MIN_DATA_MIB = 512;

/**
 * The suffixes of a tmpfs size=, each 1024 times the one before. Docker
 * passes the options of HostConfig.Tmpfs to the mount unchanged (moby
 * daemon/oci_linux.go; MergeTmpfsOptions in moby/sys mount/flags_unix.go
 * keeps the last size=), so Linux parses size= with memparse: a number with
 * an optional k, m, g, t, p or e, of either case (lib/cmdline.c), or a
 * percent of the RAM (mm/shmem.c). It has no b suffix.
 */
const UNITS = ['', 'k', 'm', 'g', 't', 'p', 'e'];

/** The options of the data directory's tmpfs mount, and the bytes of its size=: undefined for no fixed disk. */
interface DataMount {
  options: string;
  bytes: number | undefined;
}

/** The mounts, the flags, the memory limit and the disk of a server, from its data directory and its connections. */
interface ServerResources {
  mounts: Record<string, string>;
  flags: string[];
  memory: number;
  /** The bytes of the data directory: undefined for no fixed disk. */
  disk: number | undefined;
}

/** The data directory mount of `options`: the last size= counts, and a mount with no size=, or size=0, has no fixed disk. */
function dataMount(options: string): DataMount {
  const size = options
    .split(',')
    .findLast((option) => option.startsWith('size='))
    ?.slice('size='.length);
  if (size === undefined) return { options, bytes: undefined };
  const match = /^(0|[1-9]\d*)([kmgtpe]?)$/i.exec(size);
  if (match === null)
    throw new TypeError(
      `The size=${size} of ${DATA_DIRECTORY} is not a number of bytes with an optional k, m, g, t, p or e, so it gives no max_wal_size.`,
    );
  // Both groups take part in every match, so the defaults never apply.
  const [, digits = '', suffix = ''] = match;
  const bytes = Number(digits) * 1024 ** UNITS.indexOf(suffix.toLowerCase());
  return { options, bytes: bytes === 0 ? undefined : bytes };
}

/**
 * The fixture's own data directory: the engine's share, at least 512 MiB. 54
 * tests at once that each created and dropped a database wrote 684 MB, more
 * than 512 MB, so Postgres failed with "No space left on device" (#6217).
 */
function engineDataMount(share: number): DataMount {
  const mebibytes = Math.max(MIN_DATA_MIB, Math.floor(share / 2 ** 20));
  return { options: `rw,size=${mebibytes}m`, bytes: mebibytes * 2 ** 20 };
}

/**
 * The memory that the server's limit holds for each connection: twice the
 * default work_mem of 4 MB, the limit of one hash (hash_mem_multiplier 2,
 * https://www.postgresql.org/docs/current/runtime-config-resource.html). A
 * backend that sorted 200 rows used 2.1 MiB of the container's anon memory,
 * and one whose sort filled work_mem 4.9 MiB (600 backends at once, #6893).
 */
const CONNECTION_BYTES = 8 * 2 ** 20;

/** Postgres's default max_connections, the fewest a server gets. */
const MIN_CONNECTIONS = 100;

/**
 * The connections of a server: the engine's share over the memory of a
 * connection, at least the default 100. Since 54d56c96 the runner starts every
 * test of a file at once, and each test opens its own pool, so 30 tests of the
 * semaphore contract met "sorry, too many clients already" at 100 (#6893). A
 * slot costs about 53 KB of shared memory (shared_memory_size 150MB at 100,
 * 197MB at 1000), which the base memory holds.
 */
function engineConnections(share: number): number {
  return Math.max(MIN_CONNECTIONS, Math.floor(share / CONNECTION_BYTES));
}

/**
 * The resources of a server whose data directory is `data` and that takes
 * `connections` clients. WAL takes a quarter of the disk, so the databases
 * keep the rest. The 1 GB default was twice the 512 MB disk: a load filled it
 * before a checkpoint (#4940). max_wal_size "is never a hard limit", so the
 * rest is also its headroom; no archiving, slot or wal_keep_size (default 0)
 * keeps WAL past it, and the min_wal_size default of 80 MB is under it
 * (https://www.postgresql.org/docs/current/wal-configuration.html). A mount
 * with no fixed disk keeps the default. The pages of a tmpfs count in the
 * container's memory limit, so the limit is the testbed's default plus the
 * disk and the memory of the connections: a full disk is then "No space left
 * on device", and a full server "too many clients", never an OOM kill.
 */
function serverResources(
  data: DataMount,
  others: Record<string, string>,
  connections: number,
): ServerResources {
  const { options, bytes } = data;
  return {
    mounts: { ...others, [DATA_DIRECTORY]: options },
    flags: [
      ...(bytes === undefined
        ? []
        : ['-c', `max_wal_size=${Math.floor(bytes / 4 / 2 ** 20)}MB`]),
      '-c',
      `max_connections=${connections}`,
    ],
    memory: RESOURCES.Memory + (bytes ?? 0) + connections * CONNECTION_BYTES,
    disk: bytes,
  };
}

export interface PostgresOptions extends DatabaseOptions {
  user?: string;
  /**
   * Testcontainers' withTmpFs: each container path to the options of its tmpfs
   * mount, as Docker's HostConfig.Tmpfs takes them. The entries merge over the
   * server's own mount of /var/lib/postgresql (an eighth of the engine's
   * memory, at least 512 MiB), so a path the caller names replaces that
   * mount's options. max_wal_size is a quarter of the size= of the data
   * directory's mount, and the server's memory limit is 1 GiB plus that size
   * plus 8 MiB for each of its connections.
   */
  tmpFs?: Record<string, string>;
}

/** The options of a pool of a handle: the handle names the database and the user. */
export type PostgresPoolOptions = Omit<
  pg.PoolConfig,
  'connectionString' | 'database' | 'user' | 'password'
>;

/** A handle of a Postgres database that owns the pools it gives. */
export interface PostgresDatabase extends Database {
  /** A pool of this database; the disposal of the handle ends it before the drop. */
  pool(options?: PostgresPoolOptions): pg.Pool;
}

/** A template of `Postgres.template()`: `key` names everything that `build` reads. */
export interface PostgresTemplateOptions {
  /**
   * The identity of what `build` makes, such as a hash of the migration files.
   * A new key builds a new template; the same key on the same server and
   * image clones the template that a process built before.
   */
  key: string;
  /** Builds the schema and the rows of the template in its empty database; it runs once for each server and key. */
  build(database: PostgresDatabase): Promise<void>;
}

/** A template database on the shared server: each `database()` is a clone of it. */
export interface PostgresTemplate {
  /**
   * Clone the template into an isolated database; the first call on a server
   * builds the template. The signal ends each wait of the call, also the wait
   * for the build lock, but not a `build` that runs.
   */
  database(options?: CancelOptions): Promise<PostgresDatabase>;
}

/**
 * Ends `pool` fully and resolves with the number of clients that were still
 * checked out. `pool.end()` resolves before the sockets of its clients close
 * (#3305); a pool sends 'remove' once a client's socket has closed.
 */
function owned(config: pg.PoolConfig): OwnedPool<pg.Pool> {
  const pool = new pg.Pool(config);
  const open = new Set<pg.PoolClient>();
  const checkedOut = new Set<pg.PoolClient>();
  pool.on('connect', (client) => open.add(client));
  pool.on('remove', (client) => open.delete(client));
  pool.on('acquire', (client) => checkedOut.add(client));
  pool.on('release', (_error, client) => checkedOut.delete(client));
  return {
    pool,
    async end() {
      const ended = pool.ending ? undefined : pool.end();
      const leaked = [...checkedOut];
      for (const client of leaked)
        client.release(new Error('The disposal of its pool destroyed it.'));
      await ended;
      while (open.size > 0)
        await new Promise((removed) => pool.once('remove', removed));
      return leaked.length;
    },
  };
}

/**
 * A pool for a test that has no handle, such as a pool of another role. Its
 * disposal resolves once each client of the pool has closed, and rejects when
 * it destroyed a client that was still checked out.
 */
export function postgresPool(
  config: pg.PoolConfig,
): AsyncDisposable & { readonly pool: pg.Pool } {
  return disposablePool(owned(config), 'client');
}

/** PostgreSQL test configuration. Each acquisition returns an independent handle. */
export class Postgres {
  readonly #docker: DockerTestbed;
  readonly #runId: string | undefined;
  readonly #options;
  /** The resources of this instance's servers, from the engine once: its connections, and its data directory unless tmpFs names one. */
  readonly #resources: () => Promise<ServerResources>;

  constructor({
    environment,
    image = 'postgres:18-alpine',
    password = 'testpassword',
    database = 'testdb',
    user = 'postgres',
    labels,
    tmpFs,
  }: PostgresOptions) {
    this.#docker = new DockerTestbed({ environment });
    this.#runId = readRun(environment)?.id;
    this.#options = { image, password, database, user, labels };
    const { [DATA_DIRECTORY]: named, ...others } = tmpFs ?? {};
    // The constructor refuses a size= that gives no max_wal_size.
    const data = named === undefined ? undefined : dataMount(named);
    this.#resources = pMemoize(async () => {
      const share = await engineShare(this.#docker);
      return serverResources(
        data ?? engineDataMount(share),
        others,
        engineConnections(share),
      );
    });
  }

  /** Create an isolated database on the persistent shared server. The signal ends each wait of the call. */
  async database(cancel: CancelOptions = {}): Promise<PostgresDatabase> {
    const container = await this.#acquire('postgres', 'reuse', cancel);
    let database: SharedDatabase;
    try {
      database = await createSharedDatabase(
        this.#docker,
        this.#runId,
        postgres,
        container.container,
        this.#options.user,
        (name) => this.#sql(container, `CREATE DATABASE ${name}`, cancel),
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
  async start(cancel: CancelOptions = {}): Promise<PostgresDatabase> {
    const { database } = this.#options;
    const container = await this.#acquire(database, 'serve', cancel);
    return this.#handle(container, database, () => container.cleanup());
  }

  /**
   * A template database on the persistent shared server: built once for each
   * server and key, under the server's advisory lock, so concurrent processes
   * build it once (ADR 0038).
   */
  template({ key, build }: PostgresTemplateOptions): PostgresTemplate {
    const { image, user } = this.#options;
    const name = templateName(key, image, user);
    return {
      database: async (cancel = {}) => {
        const container = await this.#acquire('postgres', 'reuse', cancel);
        try {
          try {
            return await this.#clone(container, name, cancel);
          } catch (error) {
            if (!isUndefinedDatabase(error)) throw error;
          }
          await this.#build(container, name, build, cancel);
          return await this.#clone(container, name, cancel);
        } catch (error) {
          await container.disconnect();
          throw error;
        }
      },
    };
  }

  async #clone(
    container: ServiceContainer,
    template: string,
    cancel: CancelOptions,
  ): Promise<PostgresDatabase> {
    const database = await createSharedDatabase(
      this.#docker,
      this.#runId,
      postgres,
      container.container,
      this.#options.user,
      (name) =>
        this.#session(
          container,
          (session) => cloneTemplate(session, template, name),
          cancel,
        ),
      cancel,
    );
    return this.#handle(container, database.name, async () => {
      await database.drop();
      await container.disconnect();
    });
  }

  /** Builds the template `template` unless a process built it while this one waited for the lock. */
  async #build(
    container: ServiceContainer,
    template: string,
    build: PostgresTemplateOptions['build'],
    cancel: CancelOptions,
  ): Promise<void> {
    await this.#session(
      container,
      async (session) => {
        await lockTemplate(session, template);
        if (await databaseExists(session, template)) return;
        const database = await createSharedDatabase(
          this.#docker,
          this.#runId,
          postgres,
          container.container,
          this.#options.user,
          (name) => session.query(`CREATE DATABASE "${name}"`),
          cancel,
        );
        try {
          const handle = this.#handle(container, database.name, async () => {});
          try {
            await build(handle);
          } finally {
            await handle.cleanup();
          }
          await publishTemplate(session, database.name, template);
        } catch (error) {
          await database.drop();
          throw error;
        }
        await database.orphan();
        const { disk } = await this.#resources();
        if (disk !== undefined)
          await evictTemplates(session, template, Math.floor(disk / 4));
      },
      cancel,
    );
  }

  /**
   * Runs `use` on a session of the server's postgres database; the end of the
   * session releases its advisory locks. pg takes no signal, so an abort ends
   * the session, which ends its wait, and the call rejects with its reason.
   */
  async #session<T>(
    container: ServiceContainer,
    use: (session: pg.Client) => Promise<T>,
    { signal }: CancelOptions,
  ): Promise<T> {
    signal?.throwIfAborted();
    const { user, password } = this.#options;
    const session = new pg.Client({
      host: container.host,
      port: container.port,
      user,
      password,
      database: 'postgres',
    });
    // A lost connection rejects the next query of the session.
    session.on('error', () => undefined);
    using _ending =
      signal === undefined
        ? undefined
        : addAbortListener(signal, () => void session.end());
    try {
      await session.connect();
    } catch (error) {
      signal?.throwIfAborted();
      throw error;
    }
    try {
      return await use(session);
    } catch (error) {
      signal?.throwIfAborted();
      throw error;
    } finally {
      await session.end();
    }
  }

  #sql(
    container: ServiceContainer,
    sql: string,
    cancel: CancelOptions,
  ): Promise<string> {
    return succeeded(
      container.container,
      ['psql', '-U', this.#options.user, '-d', 'postgres', '-c', sql],
      cancel,
    );
  }

  async #acquire(
    database: string,
    mode: 'serve' | 'reuse',
    cancel: CancelOptions,
  ): Promise<ServiceContainer> {
    const { image, password, user, labels } = this.#options;
    const { mounts, flags, memory } = await untilAborted(
      this.#resources(),
      cancel.signal,
    );
    return this.#docker[mode](
      {
        Image: image,
        Labels: { ...labels, [KIND_LABEL]: postgres.kind },
        Env: [
          `POSTGRES_PASSWORD=${password}`,
          `POSTGRES_DB=${database}`,
          `POSTGRES_USER=${user}`,
        ],
        Cmd: flags,
        HostConfig: {
          Tmpfs: mounts,
          Memory: memory,
          MemorySwappiness: 0,
        },
      },
      {
        internalPort: 5432,
        ...cancel,
        // The entrypoint's temporary initialization server prints the first
        // ready line and listens on its socket only; the final server prints
        // the second.
        wait: {
          until: forLogMessage(
            'database system is ready to accept connections',
            { times: 2 },
          ),
          timeout: 60_000,
        },
      },
    );
  }

  #handle(
    container: ServiceContainer,
    database: string,
    release: () => Promise<void>,
  ): PostgresDatabase {
    const { image, user, password } = this.#options;
    const { host, port } = container;
    const pools = new OwnedPools<pg.Pool>('client');
    const cleanup = () => pools.dispose(release);
    return {
      connectionString: `postgresql://${user}:${password}@${host}:${port}/${database}`,
      image,
      user,
      password,
      database,
      containerId: container.container.id,
      host,
      port,
      pool: (options) =>
        // A connection string would override the options' host and port.
        pools.add(() =>
          owned({ host, port, ...options, database, user, password }),
        ),
      cleanup,
      [Symbol.asyncDispose]: cleanup,
    };
  }
}
