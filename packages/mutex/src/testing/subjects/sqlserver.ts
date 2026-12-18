import type { Clock } from '@zukhruf/async';
import { Proxy, Timeout } from '@zukhruf/chaos';
import { Server as NetServer, TcpEndpoint } from '@zukhruf/net';
import { SqlServerDataSource } from '@zukhruf/sql/mssql';
import type { SqlServerRow } from '@zukhruf/sql/sqlserver';
import type { DatabaseOptions } from '@zukhruf/testing/postgres';
import { SqlServer } from '@zukhruf/testing/sqlserver';

import {
  type SqlServerSession,
  SqlServerStore,
} from '../../lock-stores/sqlserver/sqlserver-store.ts';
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
  new SqlServerDataSource({
    server: server.host,
    port: server.port,
    user: server.user,
    password: server.password,
    database: server.database,
    options: { encrypt: false, trustServerCertificate: true },
    pool: { idleTimeoutMillis: 1_000 },
  });

/** What a connect, a statement and a close of the sessions do. */
interface Phase {
  connect(): Promise<SqlServerSession>;
  query(
    text: string,
    parameters: Record<string, string>,
  ): Promise<readonly SqlServerRow[]>;
  close(): Promise<void>;
}

/**
 * The sessions of a host over one data source. `connect` gives a session at
 * once, and each statement borrows a connection of the pool, which logs in
 * when it has none: a lease that counts from `connect` then ends on the host
 * before it ends on the server (ADR 0047). A new connection for each statement
 * took 0.6 to 1.3 s over a link of about 80 ms, more than a renewal has
 * (#5973), so the pool keeps them.
 *
 * After `close`, `connect` and each statement reject: mssql connects a closed
 * pool again at its next call, and no session of a closed host may sit in the
 * database that the fixture drops next, or the drop fails with Msg 3702
 * (#6760).
 */
class Sessions {
  #phase: Phase;

  constructor(server: Server) {
    const source = dataSource(server);
    const refused = () =>
      new Error(`The sessions of ${server.database} are closed.`);
    const session: SqlServerSession = {
      query: async (text, parameters) => [
        ...(await this.#phase.query(text, parameters)),
      ],
      on: () => undefined,
      close: () => {},
    };
    const closed: Phase = {
      connect: () => Promise.reject(refused()),
      query: () => Promise.reject(refused()),
      close: async () => {},
    };
    this.#phase = {
      connect: async () => session,
      query: (text, parameters) => source.query(text, parameters),
      close: () => {
        this.#phase = closed;
        return source[Symbol.asyncDispose]();
      },
    };
  }

  connect(): Promise<SqlServerSession> {
    return this.#phase.connect();
  }

  close(): Promise<void> {
    return this.#phase.close();
  }
}

/**
 * The sessions of each server that `sqlServerSession` gives, one for the
 * process, by login, server and database. A data source for each session
 * logged in twice for each statement, since mssql checks a login on a
 * connection of its own before its pool logs in, and under load a holder lost
 * its lease of 1 s to those logins (#8447). An idle connection closes after
 * 1 s, so a process that keeps entries can still exit. `sqlServerFixture`
 * closes the entry of its database before it drops it, and a closed entry
 * stays, so a late statement is refused and logs in to no dropped database
 * (#6760).
 */
const shared = new Map<string, Sessions>();

function sharedSessions(server: Server): Sessions {
  const key = `${server.user}@${server.host},${server.port}/${server.database}`;
  const known = shared.get(key);
  if (known !== undefined) return known;
  const sessions = new Sessions(server);
  shared.set(key, sessions);
  return sessions;
}

/**
 * A session of `server`: it logs in at its first statement, on the pool that
 * every session of the server shares, and its `close` gives nothing back. A
 * test reads the database through it, and a store over it gets one for each
 * statement.
 */
export const sqlServerSession = (server: Server): Promise<SqlServerSession> =>
  sharedSessions(server).connect();

/** Runs `SqlServerStore.install` on `server`, as the host does before it starts. */
export async function installOn(
  server: Server,
  options?: { schema?: string },
): Promise<void> {
  await using source = dataSource(server);
  await SqlServerStore.install(source, options);
}

/**
 * A new database where the host installed the store. Its disposal closes the
 * shared sessions of the database, and then drops it.
 */
export async function sqlServerFixture(
  environment: DatabaseOptions['environment'],
): Promise<Fixture> {
  const database = await new SqlServer({ environment }).database();
  const fixture = await serverFixture(database, () => installOn(database));
  return {
    location: fixture.location,
    async [Symbol.asyncDispose]() {
      try {
        await sharedSessions(database).close();
      } finally {
        await fixture[Symbol.asyncDispose]();
      }
    },
  };
}

/** A store over `connect` in the schema of the fixture. */
export const sqlServerStoreOn = (
  connect: () => Promise<SqlServerSession>,
  options: {
    heartbeatInterval: number;
    leaseDuration?: number;
    clock: Clock;
  },
) => SqlServerStore.open({ connect, ...options });

/**
 * The store over sessions of its own. A waiter tries each 500 ms, and the key
 * of a killed holder is free 10 s after its last renewal. The lease outlasts
 * the stall of a starved holder: on a Mac at load 83-99 a holder's event loop
 * stopped for 2.1-4.3 s, and a lease of 2 s lost its key there as on CI's
 * runner (#5973).
 */
async function pooledStore(location: string) {
  const sessions = new Sessions(serverAt(location));
  try {
    const store = await sqlServerStoreOn(() => sessions.connect(), {
      heartbeatInterval: 500,
      leaseDuration: 10_000,
      clock: globalThis,
    });
    return { store, close: () => sessions.close() };
  } catch (error) {
    await sessions.close();
    throw error;
  }
}

/** The store of a child process or a worker thread: its idle sessions close after 1 s, or with the process. */
export const sqlServerStore = async (location: string) =>
  (await pooledStore(location)).store;

/** The store of a child process or a worker thread over `location`. */
export const openInProcess = sqlServerStore;

const module: StoreModule = {
  url: new URL(import.meta.url),
  export: 'openInProcess',
};

export const subject: Subject<Host> = {
  name: 'SqlServerStore',
  fixture: sqlServerFixture,
  open: async (location) => {
    const { store, close } = await pooledStore(location);
    return { store, [Symbol.asyncDispose]: close };
  },
  process: { module, admit() {} },
  // A waiter sees a release only at its next try.
  grantLatency: 500,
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
      store: await sqlServerStoreOn(
        () =>
          sqlServerSession({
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
