import assert from 'node:assert/strict';

import mariadb, {
  type Pool,
  type PoolConfig,
  type PoolConnection,
} from 'mariadb';

import type { Clock } from '@zukhruf/async';
import { Proxy, Timeout } from '@zukhruf/chaos';
import { Server as NetServer, TcpEndpoint } from '@zukhruf/net';
import { waitFor } from '@zukhruf/testing/async';
import { Mariadb, mariadbPool } from '@zukhruf/testing/mariadb';
import type { DatabaseOptions } from '@zukhruf/testing/postgres';

import {
  type MariadbSession,
  MariadbStore,
} from '../../lock-stores/mariadb/mariadb-store.ts';
import {
  lockName,
  lockNameArgument,
} from '../../lock-stores/mysql/get-lock-dialect.ts';
import {
  type Fixture,
  type Host,
  type Partitionable,
  type PoolControl,
  type SessionControl,
  type StoreModule,
  type Subject,
  sharesWithProcesses,
  sharesWithThreads,
} from '../contract/subject.ts';
import { type Server, serverAt, serverFixture, serverOf } from './server.ts';

/**
 * The time limit of a one-try connect of these tests, the MariaDB server's own
 * `connect_timeout`: the same value as the MariaDB fixture of
 * `@zukhruf/testing` gives its own pools and connections (#6194). mariadb's
 * default, 1000 ms, times the whole handshake, and over an ssh:// engine the
 * handshake costs about three round trips of the link.
 */
export const connectTimeout = 10_000;

/** A new database with the token sequence that the app creates before it starts. */
export async function mariadbFixture(
  environment: DatabaseOptions['environment'],
): Promise<Fixture> {
  const database = await new Mariadb({ environment }).database();
  return serverFixture(database, async () => {
    await using owner = await mariadb.createConnection({
      connectTimeout,
      ...serverOf(database),
    });

    await owner.query('CREATE SEQUENCE mutex_tokens');
  });
}

/**
 * A pool that is configured as the MariadbStore page tells an app to. A child
 * or a thread never ends its pool, so its pool closes each idle connection
 * after one second and keeps none, which lets it exit.
 */
export const mariadbPoolConfig = (
  location: string,
  exitOnIdle: boolean,
): PoolConfig => ({
  ...serverAt(location),
  keepAliveDelay: 10_000,
  ...(exitOnIdle && { minimumIdle: 0, idleTimeout: 1 }),
});

export const mariadbStore = (pool: Pick<Pool, 'getConnection'>) =>
  new MariadbStore({
    connect: () => pool.getConnection(),
    sequence: 'mutex_tokens',
    heartbeatInterval: 5_000,
    clock: globalThis,
  });

/** The store of a child process or a worker thread over `location`: its pool keeps no idle connection, so the process can exit. */
export const openInProcess = (location: string) =>
  mariadbStore(mariadb.createPool(mariadbPoolConfig(location, true)));

const module: StoreModule = {
  url: new URL(import.meta.url),
  export: 'openInProcess',
};

export const subject: Subject<Host> = {
  name: 'MariadbStore',
  fixture: mariadbFixture,
  open: (location) => {
    const host = mariadbPool(mariadbPoolConfig(location, false));
    return {
      store: mariadbStore(host.pool),
      [Symbol.asyncDispose]: () => host[Symbol.asyncDispose](),
    };
  },
  process: { module, admit() {} },
  grantLatency: 10,
};

export const sharing = sharesWithProcesses(subject.process);

export const threadSharing = sharesWithThreads<Host>({ module, admit() {} });

const storeOn = (
  connect: () => Promise<MariadbSession>,
  heartbeatInterval: number,
  clock: Clock,
) =>
  new MariadbStore({
    connect,
    sequence: 'mutex_tokens',
    heartbeatInterval,
    clock,
  });

export const partitionable: Partitionable = {
  heartbeatInterval: 200,
  async partitionable(location, clock) {
    const server = serverAt(location);
    const proxy = new Proxy(server, { clock: globalThis });
    const hop = await new NetServer(proxy.forward, {
      allowHalfOpen: true,
    }).serve(new TcpEndpoint());
    const stack = new AsyncDisposableStack();
    const host = stack.use(
      mariadbPool({
        ...server,
        host: hop.address.address,
        port: hop.address.port,
      }),
    );
    // Closed first: the closed sockets end the sessions, so the pool can end.
    stack.use(proxy);
    stack.use(hop);
    return {
      store: storeOn(
        () => host.pool.getConnection(),
        this.heartbeatInterval,
        clock,
      ),
      partition: () => {
        proxy.add(new Timeout({ stream: 'upstream', timeout: 0 }));
        proxy.add(new Timeout({ stream: 'downstream', timeout: 0 }));
      },
      [Symbol.asyncDispose]: () => stack.disposeAsync(),
    };
  },
};

/**
 * A session that connects again by itself when the server ends its
 * connection, and tells the store nothing: no `error`, no `end`. The store's
 * listeners hear nothing. A query that fails on the ended connection runs
 * again on the new one. `reconnected` resolves once the new connection is up.
 * Queries on the new connection wait until `resume()`, so the test
 * decides when the store sees it.
 */
async function silentlyReconnectingSession(server: Server) {
  const open = async () => {
    const connection = await mariadb.createConnection({
      connectTimeout,
      ...server,
    });
    connection.on('error', () => {});
    return connection;
  };
  let current = await open();
  const id = current.threadId;
  const reconnected = Promise.withResolvers<void>();
  const resumed = Promise.withResolvers<void>();
  let reconnectedYet = false;
  current.once('end', () => {
    open().then((next) => {
      current = next;
      reconnectedYet = true;
      reconnected.resolve();
    }, reconnected.reject);
  });
  const session: MariadbSession = {
    query: async (sql, values) => {
      try {
        if (!reconnectedYet) return await current.query(sql, values);
      } catch {
        await reconnected.promise;
      }
      await resumed.promise;
      return current.query(sql, values);
    },
    on: () => session,
    off: () => session,
    release: async () => current.destroy(),
    destroy: () => current.destroy(),
  };
  return {
    session,
    id,
    /** The id of the connection that the queries run on now. */
    currentId: () => current.threadId,
    reconnected: reconnected.promise,
    resume: () => resumed.resolve(),
  };
}

export const sessionControl: SessionControl = {
  async watched(location, heartbeatInterval) {
    const server = serverAt(location);
    const host = mariadbPool(server);
    const sessions: PoolConnection[] = [];
    const admin = await mariadb.createConnection({ connectTimeout, ...server });
    return {
      store: storeOn(
        async () => {
          const session = await host.pool.getConnection();
          sessions.push(session);
          return session;
        },
        heartbeatInterval,
        globalThis,
      ),
      async killHolder() {
        const [holder] = sessions;
        assert.ok(holder, 'The store must hold a session');
        await admin.query(`KILL ${holder.threadId}`);
      },
      async [Symbol.asyncDispose]() {
        await admin.end();
        await host[Symbol.asyncDispose]();
      },
    };
  },
  async silentlyReconnecting(location, heartbeatInterval) {
    const server = serverAt(location);
    const reconnecting = await silentlyReconnectingSession(server);
    const admin = await mariadb.createConnection({ connectTimeout, ...server });
    return {
      store: storeOn(
        async () => reconnecting.session,
        heartbeatInterval,
        globalThis,
      ),
      async kill() {
        await admin.query(`KILL ${reconnecting.id}`);
      },
      reconnected: reconnecting.reconnected,
      resume: reconnecting.resume,
      async holderOf(key) {
        const rows: { holder: number | bigint | null }[] = await admin.query(
          `SELECT IS_USED_LOCK(${lockName}) AS holder`,
          [lockNameArgument(key)],
        );
        const holder = rows[0]?.['holder'];
        return {
          killed: Number(reconnecting.id),
          reconnected: Number(reconnecting.currentId()),
          holder:
            holder === null || holder === undefined
              ? undefined
              : Number(holder),
        };
      },
      async [Symbol.asyncDispose]() {
        reconnecting.resume();
        await admin.end();
      },
    };
  },
  async untilASessionWaits(t, location) {
    await using observer = await mariadb.createConnection({
      connectTimeout,
      ...serverAt(location),
    });

    await waitFor(
      async () => {
        const rows = await observer.query<{ waiting: bigint }[]>(
          `SELECT COUNT(*) AS waiting FROM information_schema.PROCESSLIST
             WHERE DB = DATABASE() AND STATE = 'User lock'`,
        );
        assert.ok(
          Number(rows[0]?.['waiting']) > 0,
          'No session waits for a lock.',
        );
      },
      { interval: 10, signal: t.signal },
    );
  },
};

export const poolControl: PoolControl = {
  pooled(location, size) {
    const host = mariadbPool({ ...serverAt(location), connectionLimit: size });
    return {
      store: storeOn(() => host.pool.getConnection(), 200, globalThis),
      async nextBorrowerHoldsALock() {
        const borrower = await host.pool.getConnection();
        try {
          const rows = await borrower.query<{ locks: number }[]>(
            'SELECT RELEASE_ALL_LOCKS() AS locks',
          );
          return Number(rows[0]?.['locks']) > 0;
        } finally {
          await borrower.release();
        }
      },
      [Symbol.asyncDispose]: () => host[Symbol.asyncDispose](),
    };
  },
};
