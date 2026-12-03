import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

import pg from 'pg';

import { untilAborted } from '@zukhruf/async';
import { test } from '@zukhruf/parameterized-test';
import { Command } from '@zukhruf/process';

import { waitFor } from '../async/wait-for.ts';
import { DockerTestbed } from '../docker/index.ts';
import { TEST_RUN_LABEL, readRun } from '../docker/run-records.ts';
import { VERIFICATION, removeScope } from '../testing/verification-scope.ts';
import { DATABASE_LABEL, DATABASE_SERVER_LABEL } from './database-record.ts';
import {
  Postgres,
  type PostgresDatabase,
  type PostgresOptions,
} from './postgres.ts';

const postgres = new Postgres({ environment: process.env });
const docker = new DockerTestbed({ environment: process.env });

/** A Postgres instance whose shared server belongs to the scope `scope` alone. */
const scoped = (scope: string, options: Partial<PostgresOptions> = {}) =>
  new Postgres({
    environment: process.env,
    labels: { [VERIFICATION]: scope },
    ...options,
  });

/** The tables of the public schema of `database`, by name. */
async function publicTables(database: PostgresDatabase): Promise<string[]> {
  const { rows } = await database
    .pool()
    .query<{ name: string }>(
      `SELECT tablename AS name FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename`,
    );
  return rows.map(({ name }) => name);
}

/**
 * A client of the database `name` through the server of the live handle
 * `through`. A disposed handle's address can be closed: on an SSH engine it is
 * a forward of the run's connection that the disposal ends (ADR 0024).
 */
const clientOf = (through: PostgresDatabase, name: string) =>
  new pg.Client({
    host: through.host,
    port: through.port,
    user: through.user,
    password: through.password,
    database: name,
  });

/** The names of the templates on the server of `observer`. */
async function templateNames(observer: PostgresDatabase): Promise<string[]> {
  const { rows } = await observer
    .pool()
    .query<{ name: string }>(
      `SELECT datname AS name FROM pg_database WHERE starts_with(datname, 'zukhruf_template_')`,
    );
  return rows.map(({ name }) => name);
}

/** A build that writes `rows` rows of 256 characters, about 290 bytes each, into a table `filler`. */
const filler = (rows: number) => async (database: PostgresDatabase) => {
  await database
    .pool()
    .query(
      `CREATE TABLE filler (id int PRIMARY KEY, body text NOT NULL); INSERT INTO filler SELECT g, repeat(md5(g::text), 8) FROM generate_series(1, ${rows}) g`,
    );
};

/** The clones of `calls`, each owned by `disposal`; a call that rejects fails the test after the others are owned. */
async function clonesOf(
  disposal: AsyncDisposableStack,
  calls: Promise<PostgresDatabase>[],
): Promise<PostgresDatabase[]> {
  const settled = await Promise.allSettled(calls);
  const clones = settled.flatMap((result) =>
    result.status === 'fulfilled' ? [disposal.use(result.value)] : [],
  );
  for (const result of settled)
    if (result.status === 'rejected') throw result.reason;
  return clones;
}

test('a build that throws while its own client is connected rejects database() with its error, drops its database, and the next database() builds again', async () => {
  // Arrange: the first build leaves a client of its database connected and throws.
  const clients: pg.Client[] = [];
  const built: string[] = [];
  let builds = 0;
  const template = postgres.template({
    key: randomUUID(),
    async build(database) {
      builds++;
      built.push(database.database);
      const client = new pg.Client({
        connectionString: database.connectionString,
      });
      client.on('error', () => undefined);
      clients.push(client);
      await client.connect();
      await client.query('CREATE TABLE items (id int)');
      if (builds === 1) throw new Error('the migration failed');
      await client.end();
    },
  });
  try {
    // Act
    await assert.rejects(template.database(), {
      message: 'the migration failed',
    });
    await using database = await template.database();

    // Assert: no template was left, so the second call built one, and the failed build's database is gone.
    assert.equal(builds, 2);
    assert.deepEqual(await publicTables(database), ['items']);
    await assert.rejects(clientOf(database, built[0]!).connect(), {
      code: '3D000',
    });
  } finally {
    for (const client of clients) await client.end();
  }
});

test('a database() whose signal aborts while it waits for the build lock of its template rejects with the reason of the signal before that build ends (#6218)', async (t) => {
  // Arrange: on a server of the test's own scope, a first call holds the
  // build lock of the key until the waiter has settled, so a waiter that
  // ignores its signal never settles.
  const scope = randomUUID();
  const events: string[] = [];
  const building = Promise.withResolvers<PostgresDatabase>();
  const settled = Promise.withResolvers<void>();
  const template = scoped(scope).template({
    key: randomUUID(),
    async build(database) {
      building.resolve(database);
      await untilAborted(settled.promise, t.signal);
      events.push('build ended');
    },
  });
  const first = template.database();
  try {
    const observer = await untilAborted(building.promise, t.signal);
    const controller = new AbortController();
    const waiter = template.database({ signal: controller.signal }).then(
      async (database) => {
        await database.cleanup();
        return 'resolved';
      },
      (error: unknown) => error,
    );
    await waitFor(
      async () => {
        const { rows } = await observer
          .pool()
          .query<{ n: number }>(
            `SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = 'postgres' AND wait_event_type = 'Lock' AND wait_event = 'advisory'`,
          );
        assert.equal(rows[0]?.n, 1);
      },
      { signal: t.signal },
    );

    // Act
    controller.abort();
    const outcome = await untilAborted(waiter, t.signal);
    events.push('waiter settled');
    settled.resolve();
    await first;

    // Assert
    assert.deepEqual(events, ['waiter settled', 'build ended']);
    assert.equal(outcome, controller.signal.reason);
  } finally {
    settled.resolve();
    const database = await first.catch(() => undefined);
    await database?.cleanup();
    await removeScope(scope);
  }
});

test('a process killed during its build leaves no template: the next database() with its key builds again and never clones the half-built database', async (t) => {
  // Arrange: a child process builds the template of the key and stops in its build.
  const key = randomUUID();
  const source = new URL('./postgres.ts', import.meta.url).href;
  await using child = await new Command(
    process.execPath,
    [
      '--input-type=module',
      '--eval',
      `
        import { Postgres } from ${JSON.stringify(source)};
        setInterval(() => {}, 1_000_000);
        await new Postgres({ environment: process.env }).template({
          key: process.argv[1],
          async build(database) {
            await database.pool().query('CREATE TABLE half (id int)');
            process.stdout.write('building\\n');
            await new Promise(() => {});
          },
        }).database();
      `,
      key,
    ],
    {
      name: 'builder',
      env: { ...process.env, NODE_TEST_CONTEXT: undefined },
      clock: globalThis,
    },
  ).start({ stdin: 'ignore', stderr: 'inherit', signal: t.signal });
  const first = await child.lines()[Symbol.asyncIterator]().next();
  assert.equal(first.value, 'building');

  // Act
  child.signal('SIGKILL');
  await child.ended;
  let builds = 0;
  await using database = await postgres
    .template({
      key,
      async build(built) {
        builds++;
        await built.pool().query('CREATE TABLE whole (id int)');
      },
    })
    .database();

  // Assert
  assert.equal(builds, 1);
  assert.deepEqual(await publicTables(database), ['whole']);
});

test('a build that leaves its own client connected still gives clones', async () => {
  // Arrange
  const clients: pg.Client[] = [];
  const template = postgres.template({
    key: randomUUID(),
    async build(database) {
      const client = new pg.Client({
        connectionString: database.connectionString,
      });
      client.on('error', () => undefined);
      clients.push(client);
      await client.connect();
      await client.query('CREATE TABLE items (id int)');
    },
  });
  try {
    // Act
    await using first = await template.database();
    await using second = await template.database();

    // Assert
    assert.deepEqual(await publicTables(first), ['items']);
    assert.deepEqual(await publicTables(second), ['items']);
  } finally {
    for (const client of clients) await client.end();
  }
});

test('a built template is marked a template and refuses each session', async () => {
  // Arrange: on a server of its own, the template of this test is the only one.
  const scope = randomUUID();
  const server = scoped(scope);
  try {
    // Act
    await using clone = await server
      .template({
        key: randomUUID(),
        async build(database) {
          await database.pool().query('CREATE TABLE items (id int)');
        },
      })
      .database();

    // Assert
    const names = await templateNames(clone);
    assert.equal(names.length, 1);
    const { rows } = await clone
      .pool()
      .query<{ datistemplate: boolean; datallowconn: boolean }>(
        'SELECT datistemplate, datallowconn FROM pg_database WHERE datname = $1',
        names,
      );
    assert.deepEqual(rows, [{ datistemplate: true, datallowconn: false }]);
    await assert.rejects(clientOf(clone, names[0]!).connect(), {
      code: '55000',
    });
  } finally {
    await removeScope(scope);
  }
});

test('two Postgres instances that ask for one key at the same time run its build once', async () => {
  // Arrange
  const key = randomUUID();
  let builds = 0;
  const build = async (database: PostgresDatabase) => {
    builds++;
    await database.pool().query('CREATE TABLE items (id int)');
  };
  const instances = [postgres, new Postgres({ environment: process.env })];
  await using disposal = new AsyncDisposableStack();

  // Act
  const clones = await clonesOf(
    disposal,
    instances.map((instance) => instance.template({ key, build }).database()),
  );

  // Assert
  assert.equal(builds, 1);
  for (const clone of clones)
    assert.deepEqual(await publicTables(clone), ['items']);
});

test('once templates take more than a quarter of the data directory, the template cloned least recently is dropped, and its next database() builds it again', async () => {
  // Arrange: three templates of about 53 MB on a server of its own, whose templates may take a quarter of 512 MiB.
  const budget = 128 * 2 ** 20;
  const scope = randomUUID();
  const server = scoped(scope, {
    tmpFs: { '/var/lib/postgresql': 'rw,size=512m' },
  });
  const builds = { first: 0, second: 0, third: 0 };
  const template = (name: keyof typeof builds) =>
    server.template({
      key: randomUUID(),
      async build(database) {
        builds[name]++;
        await filler(145_000)(database);
      },
    });
  const first = template('first');
  const second = template('second');
  const third = template('third');
  try {
    let bytes: number;
    {
      await using clone = await first.database();
      const { rows } = await clone
        .pool()
        .query<{ bytes: string }>(
          'SELECT pg_database_size(current_database()) AS bytes',
        );
      bytes = Number(rows[0]!.bytes);
    }
    assert.ok(
      2 * bytes <= budget && 3 * bytes > budget,
      `Two templates of ${bytes} bytes must fit in ${budget} bytes and three must not`,
    );
    {
      await using clone = await second.database();
    }
    {
      // The first template is cloned after the second, so the second is now the one cloned least recently.
      await using clone = await first.database();
    }
    assert.equal(builds.first, 1, 'Two templates under the quarter both stay');

    // Act: the third template puts the templates over the quarter.
    {
      await using clone = await third.database();
    }

    // Assert
    {
      await using clone = await first.database();
    }
    {
      await using clone = await second.database();
      assert.deepEqual(await publicTables(clone), ['filler']);
    }
    assert.deepEqual(builds, { first: 1, second: 2, third: 1 });
  } finally {
    await removeScope(scope);
  }
});

test("a clone writes almost no WAL: a few MiB at most, where a copy block by block writes the template's 47 MB", async () => {
  // Arrange: a template of about 47 MB on a server of its own, so no other test writes WAL there.
  const scope = randomUUID();
  const server = scoped(scope);
  const template = server.template({
    key: randomUUID(),
    build: filler(125_000),
  });
  try {
    await using observer = await template.database();
    const { lsn } = (
      await observer
        .pool()
        .query<{ lsn: string }>('SELECT pg_current_wal_lsn() AS lsn')
    ).rows[0]!;

    // Act
    await using clone = await template.database();

    // Assert
    const { rows } = await observer
      .pool()
      .query<{ bytes: string }>(
        'SELECT pg_wal_lsn_diff(pg_current_wal_lsn(), $1) AS bytes',
        [lsn],
      );
    assert.ok(
      Number(rows[0]!.bytes) < 4 * 2 ** 20,
      `The clone wrote ${rows[0]!.bytes} bytes of WAL`,
    );
    assert.deepEqual(await publicTables(clone), ['filler']);
  } finally {
    await removeScope(scope);
  }
});

test('a template on a Postgres 17 server clones, though Postgres 17 has no file_copy_method', async () => {
  // Arrange
  const seventeen = new Postgres({
    environment: process.env,
    image: 'postgres:17-alpine',
  });

  // Act
  await using clone = await seventeen
    .template({
      key: randomUUID(),
      async build(database) {
        await database.pool().query('CREATE TABLE items (id int)');
      },
    })
    .database();

  // Assert
  assert.deepEqual(await publicTables(clone), ['items']);
});

test('concurrent database() calls of one template run its build once, and each clone has what the build wrote', async () => {
  // Arrange
  let builds = 0;
  const template = postgres.template({
    key: randomUUID(),
    async build(database) {
      builds++;
      await database
        .pool()
        .query(
          `CREATE TABLE items (id int PRIMARY KEY, name text); INSERT INTO items VALUES (1, 'built')`,
        );
    },
  });
  await using disposal = new AsyncDisposableStack();

  // Act
  const clones = await clonesOf(
    disposal,
    Array.from({ length: 4 }, () => template.database()),
  );

  // Assert
  assert.equal(builds, 1);
  for (const clone of clones) {
    const { rows } = await clone.pool().query('SELECT id, name FROM items');
    assert.deepEqual(rows, [{ id: 1, name: 'built' }]);
  }
});

test('clones of one template are isolated, and the disposal of a clone drops it', async () => {
  // Arrange
  const template = postgres.template({
    key: randomUUID(),
    async build(database) {
      await database.pool().query('CREATE TABLE items (id int)');
    },
  });
  await using kept = await template.database();
  let name: string;
  let rows: { n: number }[];
  {
    await using dropped = await template.database();
    name = dropped.database;

    // Act: a row goes into one clone; the end of the scope disposes it.
    await dropped.pool().query('INSERT INTO items VALUES (1)');
    ({ rows } = await kept
      .pool()
      .query<{ n: number }>('SELECT count(*)::int AS n FROM items'));
  }

  // Assert
  assert.deepEqual(rows, [{ n: 0 }]);
  await assert.rejects(clientOf(kept, name).connect(), { code: '3D000' });
});

test('another key runs another build, and the same key on a new Postgres instance runs none', async () => {
  // Arrange
  const key = randomUUID();
  let builds = 0;
  const build = async (database: PostgresDatabase) => {
    builds++;
    await database.pool().query('CREATE TABLE items (id int)');
  };
  {
    await using clone = await postgres.template({ key, build }).database();
  }

  // Act
  {
    await using clone = await new Postgres({ environment: process.env })
      .template({ key, build })
      .database();
  }
  const reused = builds;
  {
    await using clone = await postgres
      .template({ key: randomUUID(), build })
      .database();
  }

  // Assert
  assert.equal(reused, 1);
  assert.equal(builds, 2);
});

test('a clone has a database record of the run, which the reaper reads after a crash, and neither its build nor its first clone leaves a record', async () => {
  // Arrange: on a server of its own, the records of the run there are this test's.
  const run = readRun(process.env);
  assert.ok(run, 'The test runs in a run of the Docker global setup');
  const records = async (server: string) =>
    (
      await (
        await docker.client()
      ).volumes.list({
        filters: {
          label: [
            `${DATABASE_SERVER_LABEL}=${server}`,
            `${TEST_RUN_LABEL}=${run.id}`,
          ],
        },
      })
    ).map(({ Labels }) => Labels?.[DATABASE_LABEL]);
  const scope = randomUUID();
  const server = scoped(scope);
  try {
    let name: string;
    let containerId: string;
    let held: (string | undefined)[];
    {
      // Act: the first clone fails, the template is built, and the next clone is recorded; the end of the scope disposes it.
      await using clone = await server
        .template({
          key: randomUUID(),
          async build(database) {
            await database.pool().query('CREATE TABLE items (id int)');
          },
        })
        .database();
      ({ database: name, containerId } = clone);
      held = await records(containerId);
    }

    // Assert
    assert.deepEqual(held, [name]);
    assert.deepEqual(await records(containerId), []);
  } finally {
    await removeScope(scope);
  }
});
