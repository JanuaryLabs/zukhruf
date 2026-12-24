import assert from 'node:assert/strict';
import { test } from 'node:test';

import sql from 'mssql';

import { untilAborted } from '@zukhruf/async';
import type { Container, ExecResult } from '@zukhruf/docker';

import { DockerTestbed } from '../docker/index.ts';
import { forLogMessage } from '../docker/wait-strategy.ts';
import { engine, proxyless } from '../testing/current-engine.ts';
import { EngineProxy } from '../testing/engine-proxy.ts';
import { KIND_LABEL } from './collector.ts';
import { sqlserver } from './sqlserver-collector.ts';
import { SqlServer } from './sqlserver.ts';

const docker = new DockerTestbed({ environment: process.env });

const LOGS = /^\/containers\/[^/]+\/logs$/;

/** Runs `statement` with `sqlcmd` in `container` as sa with `password`. */
const asSa = (
  container: Container,
  password: string,
  statement: string,
  signal: AbortSignal,
): Promise<ExecResult> =>
  container.exec(
    {
      Cmd: sqlserver.execute(statement),
      Env: [`MSSQL_SA_PASSWORD=${password}`],
    },
    { signal },
  );

test(
  'a dedicated SQL Server that refuses the login of sa after its ready line is ready once it takes the login (#7358)',
  { skip: proxyless },
  async (t) => {
    // Arrange: the proxy holds the readiness's follow of the server's logs,
    // so the readiness logs in only after the test gave sa another password;
    // the test gives the fixture's password back once the server refused a
    // login of sa, as SQL Server 2022 refused sa 120 ms after its ready line
    // on a loaded runner (#7358).
    const password = 'Readiness-P@ssw0rd-1';
    const refusedPassword = 'Refused-P@ssw0rd-1';
    const client = await docker.client();
    await using proxy = await EngineProxy.start(engine);
    const held = proxy.hold('GET', LOGS, async ({ path }) => {
      const [, , id] = path.split('/');
      if (id === undefined)
        throw new Error('LOGS matches /containers/<id>/logs');
      const found = await client.containers.find(decodeURIComponent(id));
      if (found === undefined) return false;
      const { Config } = await found.inspect();
      return Config?.Labels?.[KIND_LABEL] === sqlserver.kind;
    });

    // Act: the server refuses sa while the readiness tries it.
    const starting = new SqlServer({
      environment: {
        ...process.env,
        DOCKER_CONTEXT: undefined,
        DOCKER_HOST: proxy.host,
      },
      password,
    }).start({ signal: t.signal });
    const settled = Promise.allSettled([starting]);
    try {
      const { path } = await untilAborted(held.reached, t.signal);
      const [, , id] = path.split('/');
      if (id === undefined)
        throw new Error('LOGS matches /containers/<id>/logs');
      const container = await client.containers.find(decodeURIComponent(id));
      assert.ok(container, 'The dedicated server must have a container');
      await forLogMessage('Recovery is complete')({ container }, t.signal);
      const refusing = await asSa(
        container,
        password,
        `ALTER LOGIN sa WITH PASSWORD = N'${refusedPassword}'`,
        t.signal,
      );
      assert.equal(refusing.exitCode, 0, refusing.stdout + refusing.stderr);
      held.release();
      await forLogMessage("Login failed for user 'sa'")(
        { container },
        t.signal,
      );
      // A start that gave up on the refused login removed the server, and the
      // ALTER then fails: the start's rejection is the failure the test shows.
      await Promise.allSettled([
        starting,
        asSa(
          container,
          refusedPassword,
          `ALTER LOGIN sa WITH PASSWORD = N'${password}'`,
          t.signal,
        ),
      ]);
      const server = await untilAborted(starting, t.signal);

      // Assert
      const pool = await new sql.ConnectionPool(server.config).connect();
      try {
        const { recordset } = await pool
          .request()
          .query<{ database: string }>('SELECT DB_NAME() AS [database]');
        assert.deepEqual(recordset, [{ database: 'testdb' }]);
      } finally {
        await pool.close();
      }
    } finally {
      held.release();
      const [outcome] = await settled;
      if (outcome.status === 'fulfilled') await outcome.value.cleanup();
      // The proxy keeps the readiness's follow of the logs, which its client
      // left, open after the server is gone; the disposal of the proxy waits
      // for it, so the test ends its connections first.
      await proxy.close();
    }
  },
);
