import { Connection, Request, TYPES } from 'tedious';

import type { Clock } from '@zukhruf/async';
import { Proxy, Timeout } from '@zukhruf/chaos';
import { Server as NetServer, TcpEndpoint } from '@zukhruf/net';
import {
  type SqlServerQueryable as SchemaDriftSession,
  mapDriverError,
} from '@zukhruf/sql/sqlserver';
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

/** A column of a row that tedious gives with `useColumnNames` off, its default. */
interface Column {
  metadata: { colName: string };
  value: unknown;
}

/** Runs one batch on `connection`: a number parameter is an `int`, any other an `nvarchar`. */
function batch(
  connection: Connection,
  text: string,
  parameters: Readonly<Record<string, unknown>>,
) {
  return new Promise<Record<string, unknown>[]>((resolve, reject) => {
    const rows: Record<string, unknown>[] = [];
    const request = new Request(text, (error) =>
      error ? reject(error) : resolve(rows),
    );
    for (const [name, value] of Object.entries(parameters)) {
      if (typeof value === 'number')
        request.addParameter(name, TYPES.Int, value);
      else request.addParameter(name, TYPES.NVarChar, value);
    }
    request.on('row', (columns: Column[]) =>
      rows.push(
        Object.fromEntries(
          columns.map((column) => [column.metadata.colName, column.value]),
        ),
      ),
    );
    connection.execSql(request);
  });
}

/** The caller's wrapper that the SqlServerStore page shows: one tedious connection is one session. */
export async function sqlServerSession(
  server: Server,
): Promise<Connection & SqlServerSession> {
  const connection = new Connection({
    server: server.host,
    authentication: {
      type: 'default',
      options: { userName: server.user, password: server.password },
    },
    options: {
      port: server.port,
      database: server.database,
      encrypt: false,
      trustServerCertificate: true,
      requestTimeout: 0,
    },
  });
  await new Promise<void>((resolve, reject) =>
    connection.connect((error) => (error ? reject(error) : resolve())),
  );
  // A connection already has `on` and `close`, so the session only adds `query`.
  return Object.assign(connection, {
    query: (text: string, parameters: Record<string, string>) =>
      batch(connection, text, parameters),
  });
}

/**
 * The session of schema-drift that a host writes over one tedious connection
 * for `SqlServerStore.install`. Its transaction is T-SQL on the connection;
 * apply runs with XACT_ABORT on, so after an error the server may have rolled
 * it back already. It throws tedious's errors as the classes of
 * `@zukhruf/sql`, by which schema-drift knows a missing ledger.
 */
export function installSession(connection: Connection): SchemaDriftSession {
  // A transaction statement runs as a batch of its own: execSql sends each
  // request through sp_executesql, which refuses a batch that leaves a
  // transaction open.
  const control = (text: string) =>
    new Promise<void>((resolve, reject) =>
      connection.execSqlBatch(
        new Request(text, (error) =>
          error ? reject(mapDriverError(error)) : resolve(),
        ),
      ),
    );
  const session: SchemaDriftSession = {
    query: async (text, parameters) => {
      try {
        return await batch(connection, text, parameters);
      } catch (error) {
        throw mapDriverError(error);
      }
    },
    transaction: async (work) => {
      await control('BEGIN TRANSACTION');
      try {
        await work(session);
        await control('COMMIT TRANSACTION');
      } catch (error) {
        await control('IF @@TRANCOUNT > 0 ROLLBACK TRANSACTION');
        throw error;
      }
    },
  };
  return session;
}

/** Runs `SqlServerStore.install` on `server`, as the host does before it starts. */
export async function installOn(
  server: Server,
  options?: { schema?: string },
): Promise<void> {
  const connection = await sqlServerSession(server);
  try {
    await SqlServerStore.install(installSession(connection), options);
  } finally {
    connection.close();
  }
}

/** A new database where the host installed the store. */
export async function sqlServerFixture(
  environment: DatabaseOptions['environment'],
): Promise<Fixture> {
  const database = await new SqlServer({ environment }).database();
  return serverFixture(database, () => installOn(database));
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

type Connected = Awaited<ReturnType<typeof sqlServerSession>>;

/**
 * Connected sessions of `server`, as a host keeps them: `connect` gives an
 * idle one or connects a new one, and its `close` gives it back. An idle
 * session closes after 1 s on a timer that keeps nothing alive, so a worker
 * thread whose store is idle can exit; a session whose query failed closes.
 * A new connection for each statement took 0.6 to 1.3 s over a link of about
 * 80 ms, more than a renewal has (#5973).
 *
 * After `close`, `connect` rejects, and a connect in flight closes its
 * connection when it lands: no session of a closed host may sit in the
 * database that the fixture drops next, or the drop fails with Msg 3702
 * (#6760). A connection that ended never goes back to the idle ones.
 */
function sessionsOf(server: Server) {
  const idle: { connected: Connected; timer: NodeJS.Timeout }[] = [];
  const open = new Set<Connected>();
  const refused = () =>
    new Error(`The sessions of ${server.database} are closed.`);
  const lend = (connected: Connected): SqlServerSession => {
    // The phases of one loan, each with what its close does: a lent session
    // goes back to the pool, a broken one closes, a returned one does nothing.
    const returned = { close: () => {} };
    const broken = {
      close: () => {
        open.delete(connected);
        connected.close();
      },
    };
    const lent = {
      close: () => {
        if (!open.has(connected)) return;
        const timer = setTimeout(() => {
          const index = idle.findIndex(
            (entry) => entry.connected === connected,
          );
          if (index !== -1) idle.splice(index, 1);
          broken.close();
        }, 1_000);
        timer.unref();
        idle.push({ connected, timer });
      },
    };
    let phase = lent;
    return {
      async query(text, parameters) {
        try {
          return await connected.query(text, parameters);
        } catch (error) {
          if (phase === lent) phase = broken;
          throw error;
        }
      },
      on: () => undefined,
      close() {
        const ending = phase;
        phase = returned;
        ending.close();
      },
    };
  };
  // The phases of the sessions, each with what a connect and a connection
  // that lands do: an accepting one lends, a closed one refuses and closes.
  const closed = {
    connect: (): Promise<SqlServerSession> => Promise.reject(refused()),
    landed: (connected: Connected): SqlServerSession => {
      connected.close();
      throw refused();
    },
    close: () => {},
  };
  const accepting = {
    connect: async (): Promise<SqlServerSession> => {
      const entry = idle.pop();
      if (entry !== undefined) {
        clearTimeout(entry.timer);
        return lend(entry.connected);
      }
      const connected = await sqlServerSession(server);
      // A driver can emit `error` after the close, and an `error` with no listener stops the process.
      connected.on('error', () => {});
      return state.landed(connected);
    },
    landed: (connected: Connected): SqlServerSession => {
      connected.on('end', () => {
        open.delete(connected);
        const index = idle.findIndex((entry) => entry.connected === connected);
        if (index !== -1) clearTimeout(idle.splice(index, 1)[0]!.timer);
      });
      open.add(connected);
      return lend(connected);
    },
    close: () => {
      state = closed;
      for (const entry of idle.splice(0)) clearTimeout(entry.timer);
      for (const connected of open) connected.close();
      open.clear();
    },
  };
  let state: typeof accepting | typeof closed = accepting;
  return {
    connect: (): Promise<SqlServerSession> => state.connect(),
    close: (): void => state.close(),
  };
}

/**
 * The store over sessions of its own. A waiter tries each 500 ms, and the key
 * of a killed holder is free 10 s after its last renewal. The lease outlasts
 * the stall of a starved holder: on a Mac at load 83-99 a holder's event loop
 * stopped for 2.1-4.3 s, and a lease of 2 s lost its key there as on CI's
 * runner (#5973).
 */
async function pooledStore(location: string) {
  const sessions = sessionsOf(serverAt(location));
  try {
    const store = await sqlServerStoreOn(() => sessions.connect(), {
      heartbeatInterval: 500,
      leaseDuration: 10_000,
      clock: globalThis,
    });
    return { store, close: () => sessions.close() };
  } catch (error) {
    sessions.close();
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
    return {
      store,
      async [Symbol.asyncDispose]() {
        close();
      },
    };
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
