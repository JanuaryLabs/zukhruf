import assert from 'node:assert/strict';

import pg from 'pg';

import type { Clock } from '@zukhruf/async';
import { Proxy, Timeout } from '@zukhruf/chaos';
import { Server, TcpEndpoint } from '@zukhruf/net';
import type { PostgresSession as SchemaDriftSession } from '@zukhruf/schema-drift/postgres';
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
import { silentlyReconnectingSession } from '../silently-reconnecting-session.ts';

/**
 * The session of schema-drift that a host writes over node-postgres for
 * `PostgresStore.install`: queries on the pool, and a transaction on one
 * client of it.
 */
export const installSession = (pool: pg.Pool): SchemaDriftSession => ({
  query: async (sql, parameters) =>
    (await pool.query(sql, [...parameters])).rows,
  transaction: async (work) => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const inner: SchemaDriftSession = {
        query: async (sql, parameters) =>
          (await client.query(sql, [...parameters])).rows,
        transaction: async (nested) => nested(inner),
      };
      await work(inner);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  },
});

/** Runs `PostgresStore.install` on the database at `location`, as the host does before it starts. */
export async function installAt(
  location: string,
  options?: { schema?: string },
): Promise<void> {
  const pool = new pg.Pool({ connectionString: location });
  try {
    await PostgresStore.install(installSession(pool), options);
  } finally {
    await pool.end();
  }
}

/** A new database where the host installed the store; its connection string is the location. */
export async function postgresFixture(
  environment: DatabaseOptions['environment'],
): Promise<Fixture> {
  const database = await new Postgres({ environment }).database();
  try {
    await installAt(database.connectionString);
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
export const postgresStore = (pool: Pick<pg.Pool, 'connect'>) =>
  storeOn(pool, 5_000, globalThis);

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
  open: async (location) => {
    const host = postgresPool(postgresPoolConfig(location, false));
    try {
      return {
        store: await postgresStore(host.pool),
        [Symbol.asyncDispose]: () => host[Symbol.asyncDispose](),
      };
    } catch (error) {
      await host[Symbol.asyncDispose]();
      throw error;
    }
  },
  process: { module, admit() {} },
  grantLatency: 10,
};

export const sharing = sharesWithProcesses(subject.process);

export const threadSharing = sharesWithThreads<Host>({ module, admit() {} });

function storeOn(
  pool: Pick<pg.Pool, 'connect'>,
  heartbeatInterval: number,
  clock: Clock,
) {
  return PostgresStore.open({
    connect: () => pool.connect(),
    heartbeatInterval,
    clock,
  });
}

async function adminOf(location: string) {
  const admin = new pg.Client({ connectionString: location });
  await admin.connect();
  return admin;
}

export const partitionable: Partitionable = {
  unavailable: false,
  heartbeatInterval: 200,
  get lostAfter() {
    return 2 * this.heartbeatInterval;
  },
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
      store: await storeOn(host.pool, this.heartbeatInterval, clock),
      partition: () => {
        // From the cut on, pg reports on the pool the end of each idle
        // session that a release gave back, and drops it; before the cut, a
        // pool error stays a failure of the test.
        host.pool.on('error', () => {});
        proxy.add(new Timeout({ stream: 'upstream', timeout: 0 }));
        proxy.add(new Timeout({ stream: 'downstream', timeout: 0 }));
      },
      [Symbol.asyncDispose]: () => stack.disposeAsync(),
    };
  },
};

export const sessionControl: SessionControl = {
  async watched(location, heartbeatInterval) {
    const host = postgresPool({ connectionString: location });
    const admin = await adminOf(location);
    return {
      store: await storeOn(host.pool, heartbeatInterval, globalThis),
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
    const reconnecting = await silentlyReconnectingSession(async () => {
      const client = new pg.Client({ connectionString: location });
      client.on('error', () => {});
      await client.connect();
      const { rows } = await client.query<{ pid: number }>(
        'SELECT pg_backend_pid() AS pid',
      );
      return Object.assign(client, { pid: Number(rows[0]?.pid) });
    });
    const session: PostgresSession = {
      query: (text, values) =>
        reconnecting.query((connection) => connection.query(text, values)),
      on: () => session,
      off: () => session,
      release: () => void reconnecting.current().end(),
    };
    // open checks on a client of its own: the release at the end of the
    // check would end the connection that the test kills.
    const checker = Object.assign(await adminOf(location), {
      release: () => {},
    });
    const sessions: PostgresSession[] = [session, checker];
    let store: PostgresStore;
    try {
      store = await PostgresStore.open({
        connect: async () => sessions.pop() ?? session,
        heartbeatInterval,
        clock: globalThis,
      });
    } finally {
      await checker.end();
    }
    const admin = await adminOf(location);
    return {
      store,
      async kill(signal) {
        const killed = reconnecting.first.pid;
        await admin.query('SELECT pg_terminate_backend($1)', [killed]);
        await waitFor(
          async () => {
            const { rows } = await admin.query<{ listed: number }>(
              'SELECT count(*)::int AS listed FROM pg_catalog.pg_stat_activity WHERE pid = $1',
              [killed],
            );
            assert.equal(
              rows[0]?.listed,
              0,
              `The server still lists connection ${killed}`,
            );
          },
          { signal },
        );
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
          killed: reconnecting.first.pid,
          reconnected: reconnecting.current().pid,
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
  async pooled(location, size) {
    const host = postgresPool({ connectionString: location, max: size });
    return {
      store: await storeOn(host.pool, 200, globalThis),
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
