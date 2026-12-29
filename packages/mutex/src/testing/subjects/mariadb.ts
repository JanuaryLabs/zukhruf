import assert from 'node:assert/strict';

import mariadb, {
  type Pool,
  type PoolConfig,
  type PoolConnection,
} from 'mariadb';

import type { Clock } from '@zukhruf/async';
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
  type SessionControl,
  type StoreModule,
  type Subject,
  sharesWithProcesses,
} from '../contract/subject.ts';
import { silentlyReconnectingSession } from '../silently-reconnecting-session.ts';
import { serverAt, serverFixture, serverOf } from './server.ts';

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

export const subject: Subject = {
  name: 'MariadbStore',
  fixture: mariadbFixture,
  open: async (location) => {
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
        const { threadId } = holder;
        if (threadId === null) throw new Error('The session has no thread');
        await admin.query(`KILL ${threadId}`);
      },
      async [Symbol.asyncDispose]() {
        await admin.end();
        await host[Symbol.asyncDispose]();
      },
    };
  },
  async silentlyReconnecting(location, heartbeatInterval) {
    const server = serverAt(location);
    const reconnecting = await silentlyReconnectingSession(async () => {
      const connection = await mariadb.createConnection({
        connectTimeout,
        ...server,
      });
      connection.on('error', () => {});
      return connection;
    });
    const session: MariadbSession = {
      query: (sql, values) =>
        reconnecting.query((connection) => connection.query(sql, values)),
      on: () => session,
      off: () => session,
      release: async () => reconnecting.current().destroy(),
      destroy: () => reconnecting.current().destroy(),
    };
    const admin = await mariadb.createConnection({ connectTimeout, ...server });
    return {
      store: storeOn(async () => session, heartbeatInterval, globalThis),
      async kill(signal) {
        const killed = reconnecting.first.threadId;
        if (killed === null) throw new Error('The session has no thread');
        await admin.query(`KILL ${killed}`);
        await waitFor(
          async () => {
            const rows: { listed: number | bigint }[] = await admin.query(
              'SELECT COUNT(*) AS listed FROM information_schema.PROCESSLIST WHERE ID = ?',
              [killed],
            );
            assert.equal(
              Number(rows[0]?.listed),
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
        const rows: { holder: number | bigint | null }[] = await admin.query(
          `SELECT IS_USED_LOCK(${lockName}) AS holder`,
          [lockNameArgument(key)],
        );
        const holder = rows[0]?.['holder'];
        return {
          killed: Number(reconnecting.first.threadId),
          reconnected: Number(reconnecting.current().threadId),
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
