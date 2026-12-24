import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { untilAborted } from '@zukhruf/async';
import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';
import { Command } from '@zukhruf/process';

import { waitFor } from '../async/index.ts';
import { Postgres } from '../databases/postgres.ts';
import {
  childEnvironment,
  library,
  nextLine,
} from '../testing/child-process.ts';
import { docker } from '../testing/engine-client.ts';
import { JsonObject } from '../testing/json-object.ts';
import { VERIFICATION, removeScope } from '../testing/verification-scope.ts';

const image = 'alpine:latest';
const OWNER_LABEL = 'dev.zukhruf.docker-reaper.owner.v1';
const REAPER_LABEL = 'dev.zukhruf.docker-reaper.reaper.v1';
const postgresModule = JSON.stringify(
  new URL('../databases/postgres.ts', import.meta.url).href,
);

/** What a test process made, as it printed it. */
interface Made {
  /** The id of the lease of its owner. */
  owner: string;
  containers: string[];
  /** One by its name, and the anonymous one of a container. */
  volumes: string[];
  server: string;
  database: string;
}

/** What is left on the engine of what a test process made, and of its owner. */
async function remains(made: Made): Promise<string[]> {
  const found: string[] = [];
  for (const id of [made.owner, ...made.containers])
    if ((await docker.containers.find(id)) !== undefined)
      found.push(`container ${id}`);
  for (const name of made.volumes)
    if ((await docker.volumes.find(name)) !== undefined)
      found.push(`volume ${name}`);
  for (const { Id } of await docker.containers.list({
    all: true,
    filters: { label: [`${REAPER_LABEL}=${made.owner}`] },
  }))
    found.push(`reaper ${Id}`);
  const server = await docker.containers.find(made.server);
  assert.ok(server, 'this process uses the shared server too');
  const { exitCode, output, stdout } = await server.exec({
    Cmd: ['psql', '-U', 'postgres', '-Atc', 'SELECT datname FROM pg_database'],
  });
  assert.equal(exitCode, 0, output);
  if (stdout.split('\n').includes(made.database))
    found.push(`database ${made.database}`);
  return found;
}

void test.each(
  [
    'is killed',
    'disposes them and ends',
    'ends without their disposal',
  ] as const,
  (end) =>
    test(`a test process that made a dedicated server, a container with an anonymous volume, a database of a shared server and a volume, and then ${end}, leaves none of them and no reaper on the engine`, async (t) => {
      // Arrange
      const scope = randomUUID();
      const labels = { [VERIFICATION]: scope };
      try {
        // This process uses the shared server until it exits, so the server
        // stays and tells whether the database is gone.
        await using _own = await new Postgres({
          environment: process.env,
          labels,
        }).database();
        await using child = await new Command(
          process.execPath,
          [
            '--input-type=module',
            '--eval',
            `
              import { DockerTestbed } from ${library};
              import { Postgres } from ${postgresModule};
              const labels = ${JSON.stringify(labels)};
              const made = new AsyncDisposableStack();
              const postgres = new Postgres({ environment: process.env, labels });
              const testbed = new DockerTestbed({ environment: process.env });
              const dedicated = made.use(await postgres.start());
              const container = made.use(await testbed.start({ Image: ${JSON.stringify(image)}, Cmd: ['sleep', '600'], Labels: labels, Volumes: { '/data': {} } }));
              const shared = made.use(await postgres.database());
              const volume = made.use(await testbed.volume());
              const [{ Name: anonymous }] = (await container.inspect()).Mounts;
              const { Labels } = await testbed.defaults();
              console.log(JSON.stringify({
                owner: Labels[${JSON.stringify(OWNER_LABEL)}],
                containers: [dedicated.containerId, container.id],
                volumes: [volume.name, anonymous],
                server: shared.containerId,
                database: shared.database,
              }));
              for await (const _ of process.stdin);
              ${end === 'disposes them and ends' ? 'await made.disposeAsync();' : ''}
            `,
          ],
          { name: 'test process', env: childEnvironment(), clock: globalThis },
        ).start({ stderr: 'inherit', signal: t.signal });
        const line = await untilAborted(
          nextLine(child.lines()[Symbol.asyncIterator]()),
          t.signal,
        );
        const printed = JsonObject.parse(line);
        const made: Made = {
          owner: printed.text('owner'),
          containers: printed.texts('containers'),
          volumes: printed.texts('volumes'),
          server: printed.text('server'),
          database: printed.text('database'),
        };
        const whileItLives = await remains(made);

        // Act
        if (end === 'is killed') child.signal('SIGKILL');
        else child.stdin.end();
        const { exitCode, signal } = await child.ended;

        // Assert
        assert.deepEqual(
          whileItLives.map((left) => left.split(' ')[0]),
          [
            'container',
            'container',
            'container',
            'volume',
            'volume',
            'reaper',
            'database',
          ],
        );
        if (end === 'is killed') assert.equal(signal, 'SIGKILL');
        else assert.equal(exitCode, 0);
        await waitFor(async () => assert.deepEqual(await remains(made), []), {
          signal: t.signal,
          interval: 200,
        });
      } finally {
        await removeScope(scope);
      }
    }),
);

test('a process killed after the server of its database is gone leaves no undo step of the database and no reaper', async (t) => {
  // Arrange
  const scope = randomUUID();
  const labels = { [VERIFICATION]: scope };
  try {
    await using child = await new Command(
      process.execPath,
      [
        '--input-type=module',
        '--eval',
        `
          import { DockerTestbed } from ${library};
          import { Postgres } from ${postgresModule};
          const { database, containerId } = await new Postgres({ environment: process.env, labels: ${JSON.stringify(labels)} }).database();
          const { Labels } = await new DockerTestbed({ environment: process.env }).defaults();
          console.log(JSON.stringify({ database, server: containerId, owner: Labels[${JSON.stringify(OWNER_LABEL)}] }));
          setInterval(() => {}, 60_000);
        `,
      ],
      { name: 'test process', env: childEnvironment(), clock: globalThis },
    ).start({ stdin: 'ignore', stderr: 'inherit', signal: t.signal });
    const line = await untilAborted(
      nextLine(child.lines()[Symbol.asyncIterator]()),
      t.signal,
    );
    const printed = JsonObject.parse(line);
    const made = {
      database: printed.text('database'),
      server: printed.text('server'),
      owner: printed.text('owner'),
    };
    const left = async () => ({
      undoSteps: (await docker.volumes.list()).filter(({ Labels }) =>
        JSON.stringify(Labels).includes(made.database),
      ).length,
      reapers: (
        await docker.containers.list({
          all: true,
          filters: { label: [`${REAPER_LABEL}=${made.owner}`] },
        })
      ).length,
    });
    await (
      await docker.containers.find(made.server)
    )?.remove({ force: true, v: true });
    const whileItLives = await left();

    // Act
    child.signal('SIGKILL');
    await child.ended;

    // Assert
    assert.deepEqual(whileItLives, { undoSteps: 1, reapers: 1 });
    await waitFor(
      async () => assert.deepEqual(await left(), { undoSteps: 0, reapers: 0 }),
      { signal: t.signal, interval: 200 },
    );
  } finally {
    await removeScope(scope);
  }
});

test('all testbeds of a process give what they create to one owner, also when their first calls come together', async (t) => {
  // Arrange: a process of its own, whose first calls these are.
  await using child = await new Command(
    process.execPath,
    [
      '--input-type=module',
      '--eval',
      `
        import { DockerTestbed } from ${library};
        const [first, second] = [1, 2].map(() => new DockerTestbed({ environment: process.env }));
        const [container, volume, { Labels }] = await Promise.all([
          first.start({ Image: ${JSON.stringify(image)}, Cmd: ['sleep', '600'] }),
          second.volume(),
          first.defaults(),
        ]);
        const label = ${JSON.stringify(OWNER_LABEL)};
        console.log(JSON.stringify([
          Labels[label],
          (await container.inspect()).Config.Labels[label],
          (await volume.inspect()).Labels[label],
        ]));
      `,
    ],
    { name: 'test process', env: childEnvironment(), clock: globalThis },
  ).start({ stdin: 'ignore', stderr: 'inherit', signal: t.signal });

  // Act
  const line = await untilAborted(
    nextLine(child.lines()[Symbol.asyncIterator]()),
    t.signal,
  );

  // Assert
  const owners: unknown = JSON.parse(line);
  assert.ok(Array.isArray(owners));
  const owner: unknown = owners[0];
  assert.match(String(owner), /^[0-9a-f]{64}$/);
  assert.deepEqual(owners, [owner, owner, owner]);
});

test('a test file whose tests use several testbeds and a database runs under a plain node --test, with no global setup and no --test-force-exit, and its process exits by itself after its tests', async (t) => {
  // Arrange
  await using directory = await new TemporaryFiles().directory(
    'zukhruf-testing-plain-',
  );
  const file = join(directory.path, 'plain.test.ts');
  const scope = randomUUID();
  await writeFile(
    file,
    `
    import { test } from 'node:test';
    import { DockerTestbed } from ${library};
    import { Postgres } from ${postgresModule};
    test('several testbeds', { timeout: 280000 }, async () => {
      const first = new DockerTestbed({ environment: process.env });
      const second = new DockerTestbed({ environment: process.env });
      const labels = { ${JSON.stringify(VERIFICATION)}: ${JSON.stringify(scope)} };
      await first.volume();
      await second.start({ Image: ${JSON.stringify(image)}, Cmd: ['sleep', '600'], Labels: labels });
      await using database = await new Postgres({ environment: process.env, labels }).database();
    });
  `,
  );
  try {
    // Act
    const run = await new Command(process.execPath, ['--test', file], {
      env: childEnvironment(),
      name: 'node --test',
      clock: globalThis,
    }).run({ signal: t.signal });

    // Assert: it ended on its own, before the limit of this test.
    assert.equal(run.exitCode, 0, run.output);
    await waitFor(
      async () =>
        assert.deepEqual(
          await docker.containers.list({
            all: true,
            filters: { label: [`${VERIFICATION}=${scope}`] },
          }),
          [],
        ),
      { signal: t.signal, interval: 200 },
    );
  } finally {
    await removeScope(scope);
  }
});

test('a test file that imports the Docker area and makes testbeds and fixtures but creates nothing makes no engine call, so it passes with no engine', async (t) => {
  // Arrange: an engine that does not exist. Every project runs the same
  // plain node --test, so a test file that never uses Docker must not need one.
  await using directory = await new TemporaryFiles().directory(
    'zukhruf-testing-no-engine-',
  );
  const file = join(directory.path, 'no-engine.test.ts');
  await writeFile(
    file,
    `
    import { test } from 'node:test';
    import { DockerTestbed } from ${library};
    import { Postgres } from ${postgresModule};
    test('no Docker', () => {
      new DockerTestbed({ environment: process.env });
      new Postgres({ environment: process.env });
    });
  `,
  );

  // Act
  const run = await new Command(process.execPath, ['--test', file], {
    env: {
      ...childEnvironment(),
      // A selected context wins over DOCKER_HOST.
      DOCKER_CONTEXT: undefined,
      DOCKER_HOST: `unix://${join(directory.path, 'no-engine.sock')}`,
    },
    name: 'node --test',
    clock: globalThis,
  }).run({ signal: t.signal });

  // Assert
  assert.equal(run.exitCode, 0, run.output);
});
