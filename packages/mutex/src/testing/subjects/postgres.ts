import assert from 'node:assert/strict';

import pg from 'pg';

import type { Clock } from '@zukhruf/async';
import { Proxy, Timeout } from '@zukhruf/chaos';
import { PostgresDatabase } from '@zukhruf/database/postgres';
import { Server, TcpEndpoint } from '@zukhruf/net';
import { NodePostgresQueryable } from '@zukhruf/sql/pg';
import type {
  PostgresConnection,
  PostgresDataSource,
} from '@zukhruf/sql/postgres';
import { waitFor } from '@zukhruf/testing/async';
import {
  type DatabaseOptions,
  Postgres,
  postgresPool,
} from '@zukhruf/testing/postgres';

import {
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

/** A new database where nothing was made: each store provisions its sequence at its first operation. Its connection string is the location. */
export async function postgresFixture(
  environment: DatabaseOptions['environment'],
): Promise<Fixture> {
  const database = await new Postgres({ environment }).database();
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
export const postgresStore = (pool: pg.Pool) =>
  storeOn(new NodePostgresQueryable(pool, globalThis), 5_000, globalThis);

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

export const subject: Subject = {
  name: 'PostgresStore',
  fixture: postgresFixture,
  open: async (location) => {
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

function storeOn(
  source: PostgresDataSource,
  heartbeatInterval: number,
  clock: Clock,
) {
  return new PostgresStore(new PostgresDatabase(source, { schema: 'public' }), {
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
      store: storeOn(
        new NodePostgresQueryable(host.pool, globalThis),
        this.heartbeatInterval,
        clock,
      ),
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
      store: storeOn(
        new NodePostgresQueryable(host.pool, globalThis),
        heartbeatInterval,
        globalThis,
      ),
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
    const end = () => void reconnecting.current().end();
    // The connection never tells the store that it ended.
    const connection: PostgresConnection = {
      ended: new AbortController().signal,
      query: async (text, parameters) =>
        (
          await reconnecting.query((client) =>
            client.query<Record<string, unknown>>(text, [...parameters]),
          )
        ).rows,
      transaction: () =>
        Promise.reject(
          new TypeError('The store runs no transaction on a key session.'),
        ),
      release: end,
      destroy: end,
      [Symbol.asyncDispose]: async () => end(),
    };
    // The provision and isHeld run on a pool of their own: a statement of
    // theirs must not run on the connection that the test kills.
    const host = postgresPool({ connectionString: location });
    const pooled = new NodePostgresQueryable(host.pool, globalThis);
    const source: PostgresDataSource = {
      query: (text, parameters, options) =>
        pooled.query(text, parameters, options),
      transaction: (work, options) => pooled.transaction(work, options),
      reserve: async () => connection,
    };
    const admin = await adminOf(location);
    return {
      store: storeOn(source, heartbeatInterval, globalThis),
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
          holder,
        };
      },
      async [Symbol.asyncDispose]() {
        reconnecting.resume();
        await admin.end();
        await host[Symbol.asyncDispose]();
      },
    };
  },
  async untilASessionWaits(t, location) {
    const observer = await adminOf(location);
    try {
      await waitFor(
        async () => {
          const { rows } = await observer.query<{ waiting: number }>(
            `SELECT count(*)::int AS waiting FROM pg_stat_activity
             WHERE datname = current_database() AND wait_event_type = 'Lock'`,
          );
          const [row] = rows;
          if (row === undefined) throw new Error('The count gave no row');
          assert.ok(row.waiting > 0, 'No session waits for a lock.');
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
      store: storeOn(
        new NodePostgresQueryable(host.pool, globalThis),
        200,
        globalThis,
      ),
      async nextBorrowerHoldsALock() {
        const borrower = await host.pool.connect();
        try {
          const { rows } = await borrower.query<{ locks: number }>(
            `SELECT count(*)::int AS locks FROM pg_locks
             WHERE locktype = 'advisory' AND pid = pg_backend_pid()`,
          );
          const [row] = rows;
          if (row === undefined) throw new Error('The count gave no row');
          return row.locks > 0;
        } finally {
          borrower.release();
        }
      },
      [Symbol.asyncDispose]: () => host[Symbol.asyncDispose](),
    };
  },
};
