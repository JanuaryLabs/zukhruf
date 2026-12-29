import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { aborted, inspect } from 'node:util';

import type { EventMessage } from '@zukhruf/docker';
import { test } from '@zukhruf/parameterized-test';
import { Command, ExitError } from '@zukhruf/process';

import { DockerTestbed, type ServiceContainer } from '../docker/index.ts';
import { JsonObject } from '../testing/json-object.ts';
import { VERIFICATION, removeScope } from '../testing/verification-scope.ts';
import { Mysql } from './mysql.ts';
import { Postgres } from './postgres.ts';
import { sqlserver as sqlserverCollector } from './sqlserver-collector.ts';
import { SqlServer } from './sqlserver.ts';

const docker = new DockerTestbed({ environment: process.env });

/** Runs `command` in the container `id` and gives its standard output; a non-zero exit code fails. */
async function execIn(id: string, command: string[]): Promise<string> {
  const container = await (await docker.client()).containers.find(id);
  assert.ok(container, `container ${id} exists`);
  const { exitCode, stdout, output } = await container.exec({ Cmd: command });
  assert.equal(exitCode, 0, output);
  return stdout;
}

// A server whose container exits before it answers, as SQL Server 2022 aborts
// with exit code 134 on an engine whose emulation fails it (#4579). The probe
// never passes, so only the exit of the container can end the acquisition.
// The container can stop before or after its port is read, so its probe may
// not run.
test('a shared server whose container exits at once rejects with the exit code and output of its container', async (t) => {
  const scope = randomUUID();
  const body = {
    Image: 'alpine:latest',
    Entrypoint: [
      'sh',
      '-c',
      `echo "launch_sqlservr.sh: 9 Aborted ${scope}" >&2; exit 134`,
    ],
    Labels: { [VERIFICATION]: scope },
  };
  const probes: AbortSignal[] = [];
  const options = {
    internalPort: 1433,
    wait: {
      until: async (service: ServiceContainer, signal: AbortSignal) => {
        probes.push(signal);
        // The server never answers: only the exit ends the acquisition.
        await aborted(AbortSignal.any([t.signal, signal]), service);
      },
      timeout: 60_000,
    },
  };
  try {
    await assert.rejects(docker.reuse(body, options), (error: unknown) => {
      const said = inspect(error);
      assert.match(said, /exited with code 134/);
      assert.match(said, new RegExp(`9 Aborted ${scope}`));
      return true;
    });
    assert.ok(probes.every((signal) => signal.aborted));
  } finally {
    await removeScope(scope);
  }
});

interface DatabaseHandle {
  containerId: string;
  database: string;
  user: string;
  password: string;
  port: number;
}

// Run through the public package in independent Node processes, with no runner
// setup or shared JavaScript module state.
const worker = `
  import assert from 'node:assert/strict';
  import sql from 'mssql';
  import { DockerTestbed } from ${JSON.stringify(new URL('../docker/index.ts', import.meta.url).href)};
  import { Mysql } from ${JSON.stringify(new URL('./mysql.ts', import.meta.url).href)};
  import { Postgres } from ${JSON.stringify(new URL('./postgres.ts', import.meta.url).href)};
  import { SqlServer } from ${JSON.stringify(new URL('./sqlserver.ts', import.meta.url).href)};
  const helpers = { Mysql, Postgres, SqlServer };
  const docker = new DockerTestbed({ environment: process.env });
  const { helper, config, fail } = JSON.parse(process.argv[1]);
  let handle;
  try {
    {
      await using container = await new helpers[helper]({ ...config, environment: process.env }).database();
      handle = container;
      if (helper === 'Postgres') {
        const server = await (await docker.client()).containers.find(container.containerId);
        const { exitCode, output } = await server.exec({ Cmd: ['psql',
          '-U', container.user, '-d', container.database, '-v', 'ON_ERROR_STOP=1',
          '-c', 'CREATE TABLE isolated (id INT); INSERT INTO isolated VALUES (1)'] });
        assert.equal(exitCode, 0, output);
      } else if (helper === 'Mysql') {
        assert.deepEqual(await container.query('SHOW TABLES'), []);
        await container.query('CREATE TABLE isolated (id INT)');
        await container.query('INSERT INTO isolated VALUES (1)');
      } else {
        const pool = new sql.ConnectionPool(container.connectionString);
        try {
          await pool.connect();
          await pool.request().query('CREATE TABLE isolated (id INT); INSERT INTO isolated VALUES (1)');
        } finally {
          await pool.close();
        }
      }
      if (fail) throw new Error('intentional scope failure');
    }
    assert.equal(fail, false);
  } catch (error) {
    if (!fail || error.message !== 'intentional scope failure') throw error;
  }
  console.log(JSON.stringify(handle));
`;

const helpers = { Mysql, Postgres, SqlServer };

void test.each(
  [
    ['postgres', 'Postgres', { user: 'shared_tester' }],
    ['mysql', 'Mysql', {}],
    ['sqlserver', 'SqlServer', {}],
  ] as const,
  ([engine, helper, config]) =>
    test(`${engine} shares across processes while one uses it, and is replaced once it is gone`, async (t) => {
      const scope = randomUUID();
      const labels = { [VERIFICATION]: scope };
      try {
        // This process uses the server until it exits, also after the drop
        // of its database, so the server outlives each worker.
        const own = await new helpers[helper]({
          ...config,
          labels,
          environment: process.env,
        }).database();
        await own.cleanup();
        const run = async (fail: boolean): Promise<DatabaseHandle> => {
          const worked = await new Command(
            process.execPath,
            [
              '--input-type=module',
              '--eval',
              worker,
              JSON.stringify({
                helper,
                config: {
                  ...config,
                  labels,
                  database: `requested_${randomUUID()}`,
                },
                fail,
              }),
            ],
            {
              name: 'worker',
              env: { ...process.env, NODE_TEST_CONTEXT: undefined },
              clock: globalThis,
            },
          ).run({ signal: t.signal });
          if (worked.exitCode !== 0) throw new ExitError('worker', worked);
          const handle = JsonObject.parse(worked.stdout);
          return {
            containerId: handle.text('containerId'),
            database: handle.text('database'),
            user: handle.text('user'),
            password: handle.text('password'),
            port: handle.number('port'),
          };
        };

        const concurrent = await Promise.allSettled([
          run(false),
          run(false),
          run(false),
        ]);
        const first = concurrent.map((result) => {
          assert.equal(
            result.status,
            'fulfilled',
            result.status === 'rejected' ? String(result.reason) : '',
          );
          return result.value;
        });
        // Each needs only the first processes ended, so they run at once.
        const [restarted, failed] = await Promise.all([run(false), run(true)]);
        const handles = [...first, restarted, failed];
        const [server] = handles;
        assert.ok(server);
        assert.equal(
          new Set(handles.map((handle) => handle.containerId)).size,
          1,
        );
        assert.equal(
          new Set(handles.map((handle) => handle.database)).size,
          handles.length,
        );

        const names = handles.map(({ database }) => `'${database}'`).join(',');
        if (engine === 'postgres') {
          const stdout = await execIn(server.containerId, [
            'psql',
            '-U',
            server.user,
            '-d',
            'postgres',
            '-Atc',
            `SELECT COUNT(*) FROM pg_database WHERE datname IN (${names})`,
          ]);
          assert.equal(stdout.trim(), '0');
        } else if (engine === 'mysql') {
          const stdout = await execIn(server.containerId, [
            engine,
            `-u${server.user}`,
            `-p${server.password}`,
            '--batch',
            '--skip-column-names',
            '--execute',
            `SELECT COUNT(*) FROM information_schema.schemata WHERE schema_name IN (${names})`,
          ]);
          assert.equal(stdout.trim(), '0');
        } else {
          const stdout = await execIn(
            server.containerId,
            sqlserverCollector.execute(
              `SELECT COUNT(*) FROM sys.databases WHERE name IN (${names})`,
            ),
          );
          assert.equal(stdout.trim(), '0');
        }

        const client = await docker.client();
        const shared = await client.containers.find(server.containerId);
        assert.equal((await shared?.inspect())?.State?.Running, true);
        // The engine removes a shared server when it stops.
        const destroyed = await client.watch({
          filters: { container: [server.containerId], event: ['destroy'] },
          signal: t.signal,
        });
        try {
          // SQL Server outlasts Docker's 10 s grace period (a stop took
          // 10.6 s), and the claim holds for any stop, so it gets none.
          await shared?.stop({ t: 0 });
          await destroyed.find(
            (event: EventMessage) => event.Action === 'destroy',
          );
        } finally {
          destroyed.destroy();
        }
        assert.equal(
          await client.containers.find(server.containerId),
          undefined,
        );
        const replacement = await run(false);
        assert.notEqual(replacement.containerId, server.containerId);
      } finally {
        await removeScope(scope);
      }
    }),
);
