import assert from 'node:assert/strict';

import pg from 'pg';

import type { Clock } from '@zukhruf/async';
import { Proxy, Timeout } from '@zukhruf/chaos';
import { Server, TcpEndpoint } from '@zukhruf/net';
import { waitFor } from '@zukhruf/testing/async';
import {
  type DatabaseOptions,
  Postgres,
  postgresPool,
} from '@zukhruf/testing/postgres';

import {
  type PostgresSession,
  PostgresStore,
  lockNumber,
} from '../../lock-stores/postgres/postgres-store.ts';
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

/** A new database with the token sequence that the app creates before it starts; its connection string is the location. */
export async function postgresFixture(
  environment: DatabaseOptions['environment'],
): Promise<Fixture> {
  const database = await new Postgres({ environment }).database();
  try {
    const owner = new pg.Client({
      connectionString: database.connectionString,
    });
    await owner.connect();
    try {
      await owner.query('CREATE SEQUENCE mutex_tokens AS bigint CACHE 1');
    } finally {
      await owner.end();
    }
  } catch (error) {
    await database.cleanup();
    throw error;
  }
  return {
    location: database.connectionString,
    [Symbol.asyncDispose]: () => database.cleanup(),
  };
}

/**
 * A store over a pool that is configured as the PostgresStore page tells an
 * app to. A child or a thread never ends its pool, so its pool lets it exit
 * once its sessions are idle.
 */
export function postgresStore(pool: Pick<pg.Pool, 'connect'>) {
  return new PostgresStore({
    connect: () => pool.connect(),
    sequence: 'mutex_tokens',
    heartbeatInterval: 5_000,
    clock: globalThis,
  });
}

export const postgresPoolConfig = (
  location: string,
  allowExitOnIdle: boolean,
): pg.PoolConfig => ({
  connectionString: location,
  keepAlive: true,
  keepAliveInitialDelayMillis: 10_000,
  allowExitOnIdle,
});

/** The store of a child process or a worker thread over `location`. */
export const openInProcess = (location: string) =>
  postgresStore(new pg.Pool(postgresPoolConfig(location, true)));

const module: StoreModule = {
  url: new URL(import.meta.url),
  export: 'openInProcess',
};

export const subject: Subject<Host> = {
  name: 'PostgresStore',
  fixture: postgresFixture,
  open: (location) => {
    const host = postgresPool(postgresPoolConfig(location, false));
    return {
      store: postgresStore(host.pool),
      [Symbol.asyncDispose]: () => host[Symbol.asyncDispose](),
    };
  },
  process: { module, admit() {} },
  grantLatency: 10,
};

export const sharing = sharesWithProcesses(subject.process);

export const threadSharing = sharesWithThreads<Host>({ module, admit() {} });

const storeOn = (
  pool: Pick<pg.Pool, 'connect'>,
  heartbeatInterval: number,
  clock: Clock,
) =>
  new PostgresStore({
    connect: () => pool.connect(),
    sequence: 'mutex_tokens',
    heartbeatInterval,
    clock,
  });

async function adminOf(location: string) {
  const admin = new pg.Client({ connectionString: location });
  await admin.connect();
  return admin;
}

export const partitionable: Partitionable = {
  heartbeatInterval: 200,
  async partitionable(location, clock) {
    const target = new URL(location);
    const proxy = new Proxy(
      { host: target.hostname, port: Number(target.port) },
      { clock: globalThis },
    );
    const hop = await new Server(proxy.forward, {
      allowHalfOpen: true,
    }).serve(new TcpEndpoint());
    const proxied = new URL(location);
    proxied.hostname = hop.address.address;
    proxied.port = String(hop.address.port);
    const stack = new AsyncDisposableStack();
    const host = stack.use(
      postgresPool({ connectionString: proxied.toString() }),
    );
    // Closed first: the closed sockets end a release that waits for an answer, so the pool can end.
    stack.use(proxy);
    stack.use(hop);
    return {
      store: storeOn(host.pool, this.heartbeatInterval, clock),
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
async function silentlyReconnectingSession(connectionString: string) {
  const open = async () => {
    const client = new pg.Client({ connectionString });
    client.on('error', () => {});
    await client.connect();
    const { rows } = await client.query<{ pid: number }>(
      'SELECT pg_backend_pid() AS pid',
    );
    return Object.assign(client, { pid: Number(rows[0]?.pid) });
  };
  let current = await open();
  const { pid } = current;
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
  const session: PostgresSession = {
    query: async (text, values) => {
      try {
        if (!reconnectedYet) return await current.query(text, values);
      } catch {
        await reconnected.promise;
      }
      await resumed.promise;
      return current.query(text, values);
    },
    on: () => session,
    off: () => session,
    release: () => void current.end(),
  };
  return {
    session,
    pid,
    /** The backend pid of the connection that the queries run on now. */
    currentPid: () => current.pid,
    reconnected: reconnected.promise,
    resume: () => resumed.resolve(),
  };
}

export const sessionControl: SessionControl = {
  async watched(location, heartbeatInterval) {
    const host = postgresPool({ connectionString: location });
    const admin = await adminOf(location);
    return {
      store: storeOn(host.pool, heartbeatInterval, globalThis),
      async killHolder() {
        await admin.query(
          `SELECT pg_terminate_backend(pid) FROM pg_locks
           WHERE locktype = 'advisory' AND granted
             AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`,
        );
      },
      async [Symbol.asyncDispose]() {
        await admin.end();
        await host[Symbol.asyncDispose]();
      },
    };
  },
  async silentlyReconnecting(location, heartbeatInterval) {
    const reconnecting = await silentlyReconnectingSession(location);
    const admin = await adminOf(location);
    return {
      store: new PostgresStore({
        connect: async () => reconnecting.session,
        sequence: 'mutex_tokens',
        heartbeatInterval,
        clock: globalThis,
      }),
      async kill() {
        await admin.query('SELECT pg_terminate_backend($1)', [
          reconnecting.pid,
        ]);
      },
      reconnected: reconnecting.reconnected,
      resume: reconnecting.resume,
      async holderOf(key) {
        const { rows } = await admin.query<{ pid: number }>(
          `SELECT pid FROM pg_catalog.pg_locks
           WHERE locktype = 'advisory' AND granted AND objsubid = 1
             AND database = (SELECT oid FROM pg_catalog.pg_database WHERE datname = pg_catalog.current_database())
             AND ((classid::bigint << 32) | objid::bigint) = $1::bigint`,
          [lockNumber(key)],
        );
        const holder = rows[0]?.pid;
        return {
          killed: reconnecting.pid,
          reconnected: reconnecting.currentPid(),
          holder: holder === undefined ? undefined : Number(holder),
        };
      },
      async [Symbol.asyncDispose]() {
        reconnecting.resume();
        await admin.end();
      },
    };
  },
  async untilASessionWaits(t, location) {
    const observer = await adminOf(location);
    try {
      await waitFor(
        async () => {
          const { rows } = await observer.query(
            `SELECT count(*)::int AS waiting FROM pg_stat_activity
             WHERE datname = current_database() AND wait_event_type = 'Lock'`,
          );
          assert.ok(rows[0].waiting > 0, 'No session waits for a lock.');
        },
        { interval: 10, signal: t.signal },
      );
    } finally {
      await observer.end();
    }
  },
};

export const poolControl: PoolControl = {
  pooled(location, size) {
    const host = postgresPool({ connectionString: location, max: size });
    return {
      store: storeOn(host.pool, 200, globalThis),
      async nextBorrowerHoldsALock() {
        const borrower = await host.pool.connect();
        try {
          const { rows } = await borrower.query(
            `SELECT count(*)::int AS locks FROM pg_locks
             WHERE locktype = 'advisory' AND pid = pg_backend_pid()`,
          );
          return rows[0].locks > 0;
        } finally {
          borrower.release();
        }
      },
      [Symbol.asyncDispose]: () => host[Symbol.asyncDispose](),
    };
  },
};
