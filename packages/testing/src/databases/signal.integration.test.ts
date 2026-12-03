import assert from 'node:assert/strict';

import { untilAborted } from '@zukhruf/async';
import type { CancelOptions, Environment } from '@zukhruf/docker';
import { test } from '@zukhruf/parameterized-test';

import { DockerTestbed } from '../docker/index.ts';
import { engine, proxyless } from '../testing/current-engine.ts';
import { EngineProxy } from '../testing/engine-proxy.ts';
import { ClickHouse } from './clickhouse.ts';
import { Mariadb } from './mariadb.ts';
import { Mysql } from './mysql.ts';
import { Postgres } from './postgres.ts';
import { SqlServer } from './sqlserver.ts';

const docker = new DockerTestbed({ environment: process.env });

const LOGS = /^\/containers\/[^/]+\/logs$/;
const EXEC = /^\/containers\/[^/]+\/exec$/;

interface Row {
  call: string;
  /** What the call waits for when the proxy holds the request. */
  waits: string;
  method: string;
  path: string | RegExp;
  /** A text that the body of the held request has. */
  body?: string;
  /** The call has a container of its own, which its abort removes. */
  dedicated: boolean;
  act: (
    environment: Environment,
    cancel: CancelOptions,
  ) => Promise<{ cleanup(): Promise<void> }>;
}

const rows: Row[] = [
  {
    call: 'Postgres start()',
    waits: 'for its server to be ready',
    method: 'GET',
    path: LOGS,
    dedicated: true,
    act: (environment, cancel) => new Postgres({ environment }).start(cancel),
  },
  {
    call: 'Postgres database()',
    waits: 'for its CREATE DATABASE',
    method: 'POST',
    path: EXEC,
    body: 'CREATE DATABASE',
    dedicated: false,
    act: (environment, cancel) =>
      new Postgres({ environment }).database(cancel),
  },
  {
    call: 'Mysql start()',
    waits: 'for its server to be ready',
    method: 'GET',
    path: LOGS,
    dedicated: true,
    act: (environment, cancel) => new Mysql({ environment }).start(cancel),
  },
  {
    call: 'Mysql database()',
    waits: 'for its CREATE DATABASE',
    method: 'POST',
    path: EXEC,
    body: 'CREATE DATABASE',
    dedicated: false,
    act: (environment, cancel) => new Mysql({ environment }).database(cancel),
  },
  {
    call: 'Mariadb start()',
    waits: 'for its server to be ready',
    method: 'GET',
    path: LOGS,
    dedicated: true,
    act: (environment, cancel) => new Mariadb({ environment }).start(cancel),
  },
  {
    call: 'Mariadb database()',
    waits: 'for its CREATE DATABASE',
    method: 'POST',
    path: EXEC,
    body: 'CREATE DATABASE',
    dedicated: false,
    act: (environment, cancel) => new Mariadb({ environment }).database(cancel),
  },
  {
    call: 'ClickHouse start()',
    waits: 'for the first query of its readiness',
    method: 'POST',
    path: EXEC,
    body: 'clickhouse-client',
    dedicated: true,
    act: (environment, cancel) =>
      new ClickHouse({
        environment,
        image: 'clickhouse/clickhouse-server:25.8.28.1',
      }).start(cancel),
  },
  // The pull of the base comes first, so any small base gives that wait.
  {
    call: 'SqlServer start() with Full-Text Search',
    waits: 'for the pull of its base image',
    method: 'POST',
    path: '/images/create',
    dedicated: false,
    act: (environment, cancel) =>
      new SqlServer({
        environment,
        image: 'busybox:1.37.0',
        fullTextSearch: true,
      }).start(cancel),
  },
  {
    call: 'SqlServer database() with Full-Text Search',
    waits: 'for the pull of its base image',
    method: 'POST',
    path: '/images/create',
    dedicated: false,
    act: (environment, cancel) =>
      new SqlServer({
        environment,
        image: 'busybox:1.37.0',
        fullTextSearch: true,
      }).database(cancel),
  },
];

void test.each(rows, (row) =>
  test(
    `a ${row.call} whose signal aborts while it waits ${row.waits} rejects with the reason of the signal and ends that wait (#6218)`,
    { skip: proxyless },
    async (t) => {
      // Arrange: the proxy holds the request of the wait until the end of
      // the test, so a call that ignores its signal never settles.
      await using proxy = await EngineProxy.start(engine);
      const held = proxy.hold(
        row.method,
        row.path,
        1,
        ({ body }) => row.body === undefined || body.includes(row.body),
      );
      const controller = new AbortController();
      const outcome = row
        .act(
          {
            ...process.env,
            DOCKER_CONTEXT: undefined,
            DOCKER_HOST: proxy.host,
          },
          { signal: controller.signal },
        )
        .then(
          async (resource) => {
            await resource.cleanup();
            return 'resolved';
          },
          (error: unknown) => error,
        );
      try {
        const { path } = await untilAborted(held.reached, t.signal);

        // Act
        controller.abort();

        // Assert
        assert.equal(
          await untilAborted(outcome, t.signal),
          controller.signal.reason,
        );
        await untilAborted(held.left, t.signal);
        if (row.dedicated) {
          const id = decodeURIComponent(path.split('/')[2] ?? '');
          const client = await docker.client();
          assert.equal(await client.containers.find(id), undefined);
        }
      } finally {
        held.release();
        controller.abort();
        await outcome;
      }
    },
  ),
);
