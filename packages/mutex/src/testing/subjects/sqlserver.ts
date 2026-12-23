import type { Clock } from '@zukhruf/async';
import { Proxy, Timeout } from '@zukhruf/chaos';
import { SqlServerDatabase } from '@zukhruf/database/sqlserver';
import { Server as NetServer, TcpEndpoint } from '@zukhruf/net';
import { MssqlDataSource } from '@zukhruf/sql/mssql';
import type {
  SqlServerParameters,
  SqlServerQueryable,
  SqlServerRow,
} from '@zukhruf/sql/sqlserver';
import type { DatabaseOptions } from '@zukhruf/testing/postgres';
import { SqlServer } from '@zukhruf/testing/sqlserver';

import { SqlServerStore } from '../../lock-stores/sqlserver/sqlserver-store.ts';
import {
  type Fixture,
  type Host,
  type Partitionable,
  type StoreModule,
  type Subject,
  sharesWithProcesses,
  sharesWithThreads,
} from '../contract/subject.ts';
import { type Server, serverAt, serverFixture } from './server.ts';

/**
 * A data source of `server`, as a host makes one. An idle connection closes
 * after 1 s, so a child or a worker thread whose store is idle can exit.
 */
const dataSource = (server: Server) =>
  new MssqlDataSource({
    server: server.host,
    port: server.port,
    user: server.user,
    password: server.password,
    database: server.database,
    options: { encrypt: false, trustServerCertificate: true },
    pool: { idleTimeoutMillis: 1_000 },
  });

/** The data source of a host that closed: it refuses each call. */
const refusing = (database: string): SqlServerQueryable & AsyncDisposable => {
  const refused = () =>
    Promise.reject(new Error(`The data source of ${database} is closed.`));
  return {
    query: refused,
    transaction: refused,
    [Symbol.asyncDispose]: async () => {},
  };
};

/**
 * The data source of a host over `server`. Each statement borrows a
 * connection of the pool, which logs in when it has none: the login then
 * counts in the lease, which ends on the host before it ends on the server
 * (ADR 0047). A new connection for each statement took 0.6 to 1.3 s over a
 * link of about 80 ms, more than a renewal has (#5973), so the pool keeps
 * them.
 *
 * After `close`, each call rejects: mssql connects a closed pool again at its
 * next call, and no connection of a closed host may sit in the database that
 * the fixture drops next, or the drop fails with Msg 3702 (#6760).
 */
class HostSource implements SqlServerQueryable {
  #phase: SqlServerQueryable & AsyncDisposable;
  readonly #closed: SqlServerQueryable & AsyncDisposable;

  constructor(server: Server) {
    this.#phase = dataSource(server);
    this.#closed = refusing(server.database);
  }

  query(
    sql: string,
    parameters: SqlServerParameters,
    options?: { readonly signal?: AbortSignal },
  ): Promise<readonly SqlServerRow[]> {
    return this.#phase.query(sql, parameters, options);
  }

  transaction<T>(
    work: (transaction: SqlServerQueryable) => Promise<T>,
    options?: Parameters<SqlServerQueryable['transaction']>[1],
  ): Promise<T> {
    return this.#phase.transaction(work, options);
  }

  async close(): Promise<void> {
    const open = this.#phase;
    this.#phase = this.#closed;
    await open[Symbol.asyncDispose]();
  }
}

/**
 * The data source of each server that `sqlServerQueryable` gives, one for the
 * process, by login, server and database. A data source for each store logged
 * in twice for each statement, since mssql checks a login on a connection of
 * its own before its pool logs in, and under load a holder lost its lease of
 * 1 s to those logins (#8447). An idle connection closes after 1 s, so a
 * process that keeps entries can still exit. `sqlServerFixture` closes the
 * entry of its database before it drops it, and a closed entry stays, so a
 * late statement is refused and logs in to no dropped database (#6760).
 */
const shared = new Map<string, HostSource>();

function sharedSource(server: Server): HostSource {
  const key = `${server.user}@${server.host},${server.port}/${server.database}`;
  const known = shared.get(key);
  if (known !== undefined) return known;
  const source = new HostSource(server);
  shared.set(key, source);
  return source;
}

/**
 * The queryable of `server`: each statement runs on the pool that every
 * queryable of the server shares, and logs in when the pool has no idle
 * connection. A test reads the database through it, and a store runs each
 * statement on it.
 */
export const sqlServerQueryable = (server: Server): SqlServerQueryable =>
  sharedSource(server);

/**
 * A new database where nothing was made: each store provisions its table and
 * its sequence at its first operation. Its disposal closes the shared data
 * source of the database, and then drops it.
 */
export async function sqlServerFixture(
  environment: DatabaseOptions['environment'],
): Promise<Fixture> {
  const database = await new SqlServer({ environment }).database();
  const fixture = await serverFixture(database, async () => {});
  return {
    location: fixture.location,
    async [Symbol.asyncDispose]() {
      try {
        await sharedSource(database).close();
      } finally {
        await fixture[Symbol.asyncDispose]();
      }
    },
  };
}

/** A store over `queryable` in the schema `dbo`. */
export const sqlServerStoreOn = (
  queryable: SqlServerQueryable,
  options: {
    readonly heartbeatInterval: number;
    readonly leaseDuration: number;
    readonly clock: Clock;
  },
) =>
  new SqlServerStore(
    new SqlServerDatabase(queryable, { schema: 'dbo' }),
    options,
  );

/** The lease of a holder, dead or frozen, after its last renewal. */
const leaseDuration = 10_000;

/**
 * The store over a data source of its own. A waiter tries each 500 ms, and
 * the key of a killed holder is free 10 s after its last renewal. The lease
 * outlasts the stall of a starved holder: on a Mac at load 83-99 a holder's
 * event loop stopped for 2.1-4.3 s, and a lease of 2 s lost its key there as
 * on CI's runner (#5973).
 */
function pooledStore(location: string) {
  const source = new HostSource(serverAt(location));
  return {
    store: sqlServerStoreOn(source, {
      heartbeatInterval: 500,
      leaseDuration,
      clock: globalThis,
    }),
    close: () => source.close(),
  };
}

/** The store of a child process or a worker thread over `location`: its idle connections close after 1 s, or with the process. */
export const openInProcess = (location: string) => pooledStore(location).store;

const module: StoreModule = {
  url: new URL(import.meta.url),
  export: 'openInProcess',
};

export const subject: Subject<Host> = {
  name: 'SqlServerStore',
  fixture: sqlServerFixture,
  open: async (location) => {
    const { store, close } = pooledStore(location);
    return { store, [Symbol.asyncDispose]: close };
  },
  process: { module, admit() {} },
  // A waiter sees a release only at its next try.
  grantLatency: 500,
  leaseDuration,
};

export const sharing = sharesWithProcesses(subject.process);

export const threadSharing = sharesWithThreads<Host>({ module, admit() {} });

export const partitionable: Partitionable = {
  unavailable: false,
  heartbeatInterval: 200,
  lostAfter: 1_000,
  async partitionable(location, clock) {
    const server = serverAt(location);
    const proxy = new Proxy(server, { clock: globalThis });
    const hop = await new NetServer(proxy.forward, {
      allowHalfOpen: true,
    }).serve(new TcpEndpoint());
    const stack = new AsyncDisposableStack();
    stack.use(proxy);
    stack.use(hop);
    return {
      store: sqlServerStoreOn(
        sqlServerQueryable({
          ...server,
          host: hop.address.address,
          port: hop.address.port,
        }),
        {
          heartbeatInterval: this.heartbeatInterval,
          leaseDuration: this.lostAfter,
          clock,
        },
      ),
      partition: () => {
        proxy.add(new Timeout({ stream: 'upstream', timeout: 0 }));
        proxy.add(new Timeout({ stream: 'downstream', timeout: 0 }));
      },
      [Symbol.asyncDispose]: () => stack.disposeAsync(),
    };
  },
};
