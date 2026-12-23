import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { type TestContext, describe } from 'node:test';

import { untilAborted } from '@zukhruf/async';
import { ContainerNotRunningError } from '@zukhruf/docker';
import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';
import { Command, type Completed } from '@zukhruf/process';

import { waitFor } from '../async/wait-for.ts';
import { childEnvironment } from '../testing/child-process.ts';
import { engine, proxyless } from '../testing/current-engine.ts';
import { docker } from '../testing/engine-client.ts';
import { EngineProxy } from '../testing/engine-proxy.ts';
import { VERIFICATION, removeScope } from '../testing/verification-scope.ts';
import type { Database } from './database.ts';
import { Mariadb } from './mariadb.ts';
import { Mysql } from './mysql.ts';
import { Postgres } from './postgres.ts';
import { SqlServer } from './sqlserver.ts';

/** The labels of each undo step on the engine that names `name`, a database, a login or the id of a server. */
const recordsOf = async (name: string): Promise<string[]> =>
  (await docker.volumes.list())
    .map(({ Labels }) => JSON.stringify(Labels))
    .filter((labels) => labels.includes(name));

/** The logins on the server of `handle` whose name is LIKE `like`. */
async function loginsOn(handle: Database, like: string): Promise<number> {
  const { default: sql } = await import('mssql');
  const pool = new sql.ConnectionPool(handle.connectionString);
  try {
    await pool.connect();
    const { recordset } = await pool.request().input('like', like).query<{
      logins: number;
    }>('SELECT COUNT(*) AS logins FROM sys.server_principals WHERE name LIKE @like');
    const [row] = recordset;
    assert.ok(row, 'COUNT(*) answers one row');
    return row.logins;
  } finally {
    await pool.close();
  }
}

/** A database fixture, and how the test sees a database on its server. */
interface Kind {
  name: string;
  /** The fixture's class, exported from `module`. */
  fixture: string;
  module: string;
  create: (environment: NodeJS.ProcessEnv, scope: string) => Promise<Database>;
  /** Whether `name` is a database on the server of `handle`. */
  exists: (handle: Database, name: string) => Promise<boolean>;
}

const labels = (scope: string) => ({ [VERIFICATION]: scope });

/** Runs `command` in the server of `handle` and gives its standard output. */
async function execIn(handle: Database, command: string[]): Promise<string> {
  const container = await docker.containers.find(handle.containerId);
  assert.ok(container);
  const { exitCode, stdout, output } = await container.exec({ Cmd: command });
  assert.equal(exitCode, 0, output);
  return stdout.trim();
}

const mysqlFamilyExists =
  (client: string) => async (handle: Database, name: string) =>
    (await execIn(handle, [
      client,
      `-u${handle.user}`,
      `-p${handle.password}`,
      '--batch',
      '--skip-column-names',
      '--execute',
      `SELECT COUNT(*) FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = '${name}'`,
    ])) === '1';

const kinds: Kind[] = [
  {
    name: 'postgres',
    fixture: 'Postgres',
    module: '../databases/postgres.ts',
    create: (environment, scope) =>
      new Postgres({ environment, labels: labels(scope) }).database(),
    exists: async (handle, name) =>
      (await execIn(handle, [
        'psql',
        '-U',
        handle.user,
        '-d',
        'postgres',
        '-Atc',
        `SELECT COUNT(*) FROM pg_database WHERE datname = '${name}'`,
      ])) === '1',
  },
  {
    name: 'mysql',
    fixture: 'Mysql',
    module: '../databases/mysql.ts',
    create: (environment, scope) =>
      new Mysql({ environment, labels: labels(scope) }).database(),
    exists: mysqlFamilyExists('mysql'),
  },
  {
    name: 'mariadb',
    fixture: 'Mariadb',
    module: '../databases/mariadb.ts',
    create: (environment, scope) =>
      new Mariadb({ environment, labels: labels(scope) }).database(),
    exists: mysqlFamilyExists('mariadb'),
  },
  {
    name: 'sqlserver',
    fixture: 'SqlServer',
    module: '../databases/sqlserver.ts',
    create: (environment, scope) =>
      new SqlServer({ environment, labels: labels(scope) }).database(),
    exists: async (handle, name) => {
      const { default: sql } = await import('mssql');
      const pool = new sql.ConnectionPool(handle.connectionString);
      try {
        await pool.connect();
        const { recordset } = await pool
          .request()
          .input('name', name)
          .query('SELECT COUNT(*) AS n FROM sys.databases WHERE name = @name');
        return recordset[0].n === 1;
      } finally {
        await pool.close();
      }
    },
  },
];

const postgres = kinds[0]!;
const sqlserver = kinds[3]!;

/**
 * A test file that takes a database of `kind` on the server of
 * `scope`, writes its name to `statePath`, then runs `ending`, which
 * reads the database's handle as `handle`.
 */
const workerSource = (
  kind: Kind,
  scope: string,
  statePath: string,
  ending: string,
) => `
  import { test } from 'node:test';
  import { writeFile } from 'node:fs/promises';
  import { ${kind.fixture} } from ${JSON.stringify(new URL(kind.module, import.meta.url).href)};
  test('a database', { timeout: 400000 }, async () => {
    const handle = await new ${kind.fixture}({ environment: process.env, labels: ${JSON.stringify(labels(scope))} }).database();
    const { database } = handle;
    await writeFile(${JSON.stringify(statePath)}, JSON.stringify({ database }));
    ${ending}
  });
`;

/** Runs `file` with `node --test`, and gives its end and output. */
function runFile(
  file: string,
  environment: Record<string, string | undefined> = {},
): Promise<Completed> {
  return new Command(process.execPath, ['--test', file], {
    env: { ...childEnvironment(), ...environment },
    clock: globalThis,
  }).run();
}

async function readState(
  t: TestContext,
  statePath: string,
): Promise<{ database: string }> {
  return waitFor(async () => JSON.parse(await readFile(statePath, 'utf8')), {
    signal: t.signal,
    interval: 100,
  });
}

// Each test below scopes its servers with a label of its own (VERIFICATION), so each gets servers of its own, and they run at the same time.
describe('the databases of a test process', () => {
  void test.each(kinds, (kind) =>
    test(
      `a database whose test process was killed is dropped by the reaper of that process (${kind.name})`,
      { timeout: 600_000 },
      async (t) => {
        await using directory = await new TemporaryFiles().directory(
          'zukhruf-testing-database-cleanup-',
        );
        const scope = randomUUID();
        try {
          // The database of this test process, another owner, on the same server:
          // the reaper of the killed process leaves it.
          await using own = await kind.create(process.env, scope);
          const statePath = join(directory.path, 'state.json');
          const file = join(directory.path, 'worker.test.ts');
          await writeFile(
            file,
            workerSource(
              kind,
              scope,
              statePath,
              "process.kill(process.pid, 'SIGKILL');",
            ),
          );

          const run = await runFile(file);

          assert.notEqual(run.exitCode, 0, run.output);
          const { database } = await readState(t, statePath);
          // The reaper drops it after the end of the test process.
          await waitFor(
            async () =>
              assert.equal(await kind.exists(own, database), false, run.output),
            { signal: t.signal, interval: 200 },
          );
          assert.equal(await kind.exists(own, own.database), true);
        } finally {
          await removeScope(scope);
        }
      },
    ),
  );

  void test.each(kinds, (kind) =>
    test(
      `a process killed after the undo step of its database and before the create leaves neither (${kind.name})`,
      { skip: proxyless, timeout: 600_000 },
      async (t) => {
        await using directory = await new TemporaryFiles().directory(
          'zukhruf-testing-database-cleanup-',
        );
        const scope = randomUUID();
        try {
          await using own = await kind.create(process.env, scope);
          await using proxy = await EngineProxy.start(engine);
          const recorded = Promise.withResolvers<string>();
          // The engine makes the undo step, and its process never gets the answer, so it cannot create the database.
          proxy.intercept('POST', '/volumes/create', async ({ body }, left) => {
            if (!body.includes('DROP DATABASE')) return;
            const record = await docker.volumes.create(JSON.parse(body));
            recorded.resolve(record.name);
            if (!left.aborted) await once(left, 'abort');
            throw new Error(
              'The process that asked for the undo step is gone.',
            );
          });
          const pidPath = join(directory.path, 'pid');
          const file = join(directory.path, 'worker.test.ts');
          await writeFile(
            file,
            `import { writeFileSync } from 'node:fs';
  writeFileSync(${JSON.stringify(pidPath)}, String(process.pid));
  ${workerSource(kind, scope, join(directory.path, 'state.json'), '')}`,
          );
          const run = runFile(file, {
            DOCKER_CONTEXT: undefined,
            DOCKER_HOST: proxy.host,
          });
          const record = await untilAborted(
            Promise.race([
              recorded.promise,
              run.then(({ output }) => {
                throw new Error(`The process ended first:\n${output}`);
              }),
            ]),
            t.signal,
          );
          const [labels = ''] = (await docker.volumes.list())
            .filter(({ Name }) => Name === record)
            .map(({ Labels }) => JSON.stringify(Labels));
          const [database] = /test_[0-9a-f]+/.exec(labels) ?? [];
          assert.ok(database, labels);
          assert.ok(labels.includes(own.containerId), labels);

          process.kill(Number(await readFile(pidPath, 'utf8')), 'SIGKILL');

          const { output } = await run;
          await waitFor(
            async () => assert.deepEqual(await recordsOf(database), [], output),
            { signal: t.signal, interval: 200 },
          );
          assert.equal(await kind.exists(own, database), false);
        } finally {
          await removeScope(scope);
        }
      },
    ),
  );

  void test.each(kinds, (kind) =>
    test(
      `a disposal drops its database and removes its undo step, which holds no password (${kind.name})`,
      { timeout: 300_000 },
      async () => {
        const scope = randomUUID();
        try {
          await using own = await kind.create(process.env, scope);
          const handle = await kind.create(process.env, scope);
          const records = await recordsOf(handle.database);
          assert.equal(records.length, 1);
          assert.ok(!records.join('').includes(handle.password));

          await handle[Symbol.asyncDispose]();

          assert.deepEqual(await recordsOf(handle.database), []);
          assert.equal(await kind.exists(own, handle.database), false);
        } finally {
          await removeScope(scope);
        }
      },
    ),
  );

  test(
    'a login of a SQL Server database whose test process was killed is dropped by the reaper of that process',
    { timeout: 600_000 },
    async (t) => {
      await using directory = await new TemporaryFiles().directory(
        'zukhruf-testing-database-cleanup-',
      );
      const scope = randomUUID();
      try {
        await using own = await sqlserver.create(process.env, scope);
        const statePath = join(directory.path, 'state.json');
        const loginPath = join(directory.path, 'login');
        const file = join(directory.path, 'worker.test.ts');
        await writeFile(
          file,
          workerSource(
            sqlserver,
            scope,
            statePath,
            `const login = await handle.login();
    await writeFile(${JSON.stringify(loginPath)}, login.user);
    process.kill(process.pid, 'SIGKILL');`,
          ),
        );

        const run = await runFile(file);

        assert.notEqual(run.exitCode, 0, run.output);
        const { database } = await readState(t, statePath);
        const user = await readFile(loginPath, 'utf8');
        // The reaper drops the login before its database, so a dropped database says that the login is gone.
        await waitFor(
          async () =>
            assert.equal(
              await sqlserver.exists(own, database),
              false,
              run.output,
            ),
          { signal: t.signal, interval: 200 },
        );
        assert.equal(await loginsOn(own, user), 0, run.output);
        await waitFor(
          async () => assert.deepEqual(await recordsOf(user), [], run.output),
          { signal: t.signal, interval: 200 },
        );
      } finally {
        await removeScope(scope);
      }
    },
  );

  test(
    'a disposal of a SQL Server login drops it and removes its undo step, which holds no password',
    { timeout: 300_000 },
    async () => {
      const scope = randomUUID();
      try {
        await using own = await sqlserver.create(process.env, scope);
        await using handle = await new SqlServer({
          environment: process.env,
          labels: labels(scope),
        }).database();
        const login = await handle.login();
        const records = await recordsOf(login.user);
        assert.equal(records.length, 1);
        assert.ok(!records.join('').includes(login.password));
        assert.ok(!records.join('').includes(handle.password));

        await login[Symbol.asyncDispose]();

        assert.deepEqual(await recordsOf(login.user), []);
        assert.equal(await loginsOn(own, login.user), 0);
      } finally {
        await removeScope(scope);
      }
    },
  );

  test(
    'a login of a SQL Server database whose create fails leaves no login and no undo step',
    { timeout: 300_000 },
    async () => {
      const scope = randomUUID();
      try {
        await using own = await sqlserver.create(process.env, scope);
        const handle = await new SqlServer({
          environment: process.env,
          labels: labels(scope),
        }).database();
        // CREATE USER fails in a database that is gone, and rolls back its CREATE LOGIN.
        await handle[Symbol.asyncDispose]();

        await assert.rejects(handle.login(), /Database .* does not exist/);

        assert.deepEqual(await recordsOf(handle.database), []);
        assert.equal(await loginsOn(own, 'zukhruf[_]login[_]%'), 0);
      } finally {
        await removeScope(scope);
      }
    },
  );

  test(
    'a disposal drops a Postgres database whose server has a user of its own',
    { timeout: 300_000 },
    async () => {
      const scope = randomUUID();
      const server = new Postgres({
        environment: process.env,
        user: 'owner',
        labels: labels(scope),
      });
      try {
        await using own = await server.database();
        const handle = await server.database();

        await handle[Symbol.asyncDispose]();

        assert.equal(await postgres.exists(own, handle.database), false);
      } finally {
        await removeScope(scope);
      }
    },
  );

  test(
    'a disposal whose drop fails rejects, and keeps the database and its undo step',
    { timeout: 300_000 },
    async () => {
      const scope = randomUUID();
      try {
        await using own = await postgres.create(process.env, scope);
        const handle = await postgres.create(process.env, scope);
        const server = await docker.containers.find(handle.containerId);
        assert.ok(server);

        // A paused server refuses each exec, and still holds its databases.
        await server.pause();
        try {
          await assert.rejects(
            async () => await handle[Symbol.asyncDispose](),
            ContainerNotRunningError,
          );
        } finally {
          await server.unpause();
        }

        assert.equal((await recordsOf(handle.database)).length, 1);
        assert.equal(await postgres.exists(own, handle.database), true);
      } finally {
        await removeScope(scope);
      }
    },
  );

  test(
    'a database that a test process only took is dropped when the process ends',
    { timeout: 300_000 },
    async (t) => {
      await using directory = await new TemporaryFiles().directory(
        'zukhruf-testing-database-cleanup-',
      );
      const scope = randomUUID();
      try {
        await using own = await postgres.create(process.env, scope);
        const statePath = join(directory.path, 'state.json');
        const file = join(directory.path, 'worker.test.ts');
        // The test never disposes its database.
        await writeFile(file, workerSource(postgres, scope, statePath, ''));

        const run = await runFile(file);

        assert.equal(run.exitCode, 0, run.output);
        const { database } = await readState(t, statePath);
        // The reaper drops it after the end of the test process.
        await waitFor(
          async () =>
            assert.equal(
              await postgres.exists(own, database),
              false,
              run.output,
            ),
          { signal: t.signal, interval: 200 },
        );
      } finally {
        await removeScope(scope);
      }
    },
  );
});
