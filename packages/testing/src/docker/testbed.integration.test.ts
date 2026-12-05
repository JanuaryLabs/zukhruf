import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { test } from 'node:test';
import { aborted } from 'node:util';

import pg from 'pg';

import { ConnectionFailedError, ContainerNotFoundError } from '@zukhruf/docker';
import { TemporaryFiles } from '@zukhruf/fs';
import { Command, ExitError } from '@zukhruf/process';

import { retryUntilReady } from '../async/index.ts';
import { engine, engineAddress, proxyless } from '../testing/current-engine.ts';
import { EngineProxy } from '../testing/engine-proxy.ts';
import { library } from '../testing/global-setup-run.ts';
import { LEASE_LABEL } from './engine-lease.ts';
import { DockerTestbed, type SharedDocker, forLogMessage } from './index.ts';

const image = 'alpine:latest';

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Removes each container that carries `label=value`. A reuse() server has no
 * run label, and the global teardown keeps the servers of this version, so only
 * this removes a server that one test made.
 */
async function removeLabelled(
  docker: SharedDocker,
  label: string,
): Promise<void> {
  for (const { Id } of await docker.containers.list({
    all: true,
    filters: { label: [label] },
  }))
    await (await docker.containers.find(Id))?.remove({ force: true, v: true });
}

test('a served database answers from this machine at the address of the engine’s host and the port that the engine published there, with no SSH channel, and the engine publishes it on that address only', async () => {
  // Arrange
  const testbed = new DockerTestbed({ environment: process.env });

  // Act
  await using server = await testbed.serve(
    { Image: 'postgres:18-alpine', Env: ['POSTGRES_PASSWORD=test'] },
    {
      internalPort: 5432,
      wait: {
        until: ({ container }) =>
          retryUntilReady(
            async () => {
              const { exitCode, output } = await container.exec({
                Cmd: ['pg_isready', '-h', '127.0.0.1', '-U', 'postgres'],
              });
              if (exitCode !== 0) throw new Error(output);
            },
            { maxRetryTime: 60_000 },
          ),
        timeout: 60_000,
      },
    },
  );

  // Assert
  const client = new pg.Client({
    host: server.host,
    port: server.port,
    user: 'postgres',
    password: 'test',
    connectionTimeoutMillis: 3_000,
  });
  try {
    await client.connect();
    assert.deepEqual((await client.query('SELECT 42 AS value')).rows, [
      { value: 42 },
    ]);
  } finally {
    await client.end();
  }
  const address = await engineAddress();
  const inspected = await server.container.inspect();
  assert.deepEqual(inspected.NetworkSettings?.Ports?.['5432/tcp'], [
    { HostIp: address, HostPort: String(server.port) },
  ]);
  assert.equal(server.host, address);
});

test('a started container gets no memory limit, CPU quota or CPU weight from the testbed, and the Memory, NanoCpus and CpuShares of its body as they are', async () => {
  // Arrange
  const testbed = new DockerTestbed({ environment: process.env });

  // Act
  await using plain = await testbed.start({
    Image: image,
    Cmd: ['sleep', '60'],
  });
  await using given = await testbed.start({
    Image: image,
    Cmd: ['sleep', '60'],
    HostConfig: {
      Memory: 512 * 1024 ** 2,
      NanoCpus: 500_000_000,
      CpuShares: 512,
    },
  });

  // Assert
  const limits = async (container: typeof plain) => {
    const { HostConfig } = await container.inspect();
    return {
      memory: HostConfig?.Memory,
      quota: HostConfig?.NanoCpus,
      weight: HostConfig?.CpuShares,
    };
  };
  assert.deepEqual(await limits(plain), { memory: 0, quota: 0, weight: 0 });
  assert.deepEqual(await limits(given), {
    memory: 512 * 1024 ** 2,
    quota: 500_000_000,
    weight: 512,
  });
});

test('a started container runs with the hostname, environment, labels, binds, tmpfs and IPC namespace of its body, and the run label', async () => {
  // Arrange
  const testbed = new DockerTestbed({ environment: process.env });
  await using volume = await testbed.volume();
  const scope = randomUUID();

  // Act
  await using container = await testbed.start({
    Image: image,
    Cmd: ['sleep', '60'],
    Hostname: 'fixture-host',
    Env: ['GREETING=hello world'],
    Labels: { 'dev.zukhruf.testing.verification': scope },
    HostConfig: {
      Binds: [`${volume.name}:/data`, `${volume.name}:/readonly:ro`],
      Tmpfs: { '/scratch': 'rw,size=8m' },
      IpcMode: 'host',
    },
  });

  // Assert
  const shell = (script: string) =>
    container.exec({ Cmd: ['sh', '-c', script] });
  assert.equal((await shell('hostname')).stdout, 'fixture-host\n');
  assert.equal((await shell('echo "$GREETING"')).stdout, 'hello world\n');
  assert.equal((await shell('echo kept > /data/file')).exitCode, 0);
  assert.equal((await shell('cat /readonly/file')).stdout, 'kept\n');
  assert.notEqual((await shell('touch /readonly/other')).exitCode, 0);
  assert.match(
    (await shell('grep " /scratch " /proc/mounts')).stdout,
    /^tmpfs \/scratch tmpfs rw.*size=8192k/,
  );
  const inspected = await container.inspect();
  assert.equal(inspected.HostConfig?.IpcMode, 'host');
  const labels = inspected.Config?.Labels ?? {};
  assert.deepEqual(
    {
      verification: labels['dev.zukhruf.testing.verification'],
      run: labels['dev.zukhruf.testing.run'],
    },
    { verification: scope, run: process.env.ZUKHRUF_TESTING_RUN_ID },
  );
  assert.ok(process.env.ZUKHRUF_TESTING_RUN_ID, 'the test runs in a run');
});

test('run gives the output and a non-zero exit code of a container, and removes it', async () => {
  // Arrange
  const testbed = new DockerTestbed({ environment: process.env });
  const scope = randomUUID();

  // Act: the container's hostname is the start of its id.
  const result = await testbed.run({
    Image: image,
    Cmd: ['sh', '-c', 'echo printed; hostname >&2; exit 3'],
    Labels: { 'dev.zukhruf.testing.verification': scope },
  });

  // Assert
  const id = result.stderr.trim();
  assert.match(id, /^[\da-f]{12}$/);
  assert.deepEqual(
    { exitCode: result.exitCode, stdout: result.stdout },
    { exitCode: 3, stdout: 'printed\n' },
  );
  const client = await testbed.client();
  assert.equal(await client.containers.find(id), undefined);
});

test('a served server whose readiness fails is removed, and the failure has the readiness error as its cause', async () => {
  // Arrange
  const testbed = new DockerTestbed({ environment: process.env });
  const client = await testbed.client();
  const scope = randomUUID();
  const served: string[] = [];

  // Act
  const failure = await testbed
    .serve(
      {
        Image: image,
        Cmd: ['sleep', '60'],
        Labels: { 'dev.zukhruf.testing.verification': scope },
      },
      {
        internalPort: 8080,
        wait: {
          until: ({ container }) => {
            served.push(container.id);
            throw new Error('not ready');
          },
          timeout: 60_000,
        },
      },
    )
    .then(
      () => assert.fail('serve resolved'),
      (error: unknown) => error,
    );

  // Assert
  assert.ok(Error.isError(failure));
  assert.deepEqual(failure.cause, new Error('not ready'));
  assert.equal(served.length, 1);
  // serve() awaits the forced removal before it rejects.
  assert.equal(await client.containers.find(served[0] ?? ''), undefined);
});

test('a served server whose container exits before it is ready is removed, and the failure has its output and its exit code as its cause', async () => {
  // Arrange: the container waits on a FIFO, so it publishes its port, and
  // exits when the readiness check writes the FIFO.
  const testbed = new DockerTestbed({ environment: process.env });
  const client = await testbed.client();
  const scope = randomUUID();
  const served: string[] = [];

  // Act
  const failure = await testbed
    .serve(
      {
        Image: image,
        Cmd: [
          'sh',
          '-c',
          `mkfifo /tmp/exit; echo printed-${scope}; read -r _ < /tmp/exit; exit 3`,
        ],
        Labels: { 'dev.zukhruf.testing.verification': scope },
      },
      {
        internalPort: 8080,
        wait: {
          until: async ({ container }, exited) => {
            served.push(container.id);
            await container.exec({ Cmd: ['sh', '-c', 'echo > /tmp/exit'] });
            // The signal aborts after the exit has failed the acquisition.
            await aborted(exited, container);
            throw new Error('the server stopped');
          },
          timeout: 60_000,
        },
      },
    )
    .then(
      () => assert.fail('serve resolved'),
      (error: unknown) => error,
    );

  // Assert
  assert.ok(Error.isError(failure));
  assert.match(failure.message, new RegExp(`printed-${scope}`));
  assert.ok(Error.isError(failure.cause));
  assert.match(
    failure.cause.message,
    /exited with code 3 before it was ready:\n/,
  );
  assert.equal(served.length, 1);
  // serve() awaits the forced removal before it rejects.
  assert.equal(await client.containers.find(served[0] ?? ''), undefined);
});

test('handles keep the engine of the first acquisition when the environment changes', async () => {
  // Arrange
  const environment = { ...process.env };
  const testbed = new DockerTestbed({ environment });
  await using first = await testbed.start({
    Image: image,
    Cmd: ['sleep', '60'],
  });
  const host = (await testbed.client()).host;

  // Act: the environment now names an engine that does not exist.
  environment.DOCKER_HOST = 'unix:///nonexistent/docker-test.sock';
  delete environment.DOCKER_CONTEXT;
  await using second = await testbed.start({
    Image: image,
    Cmd: ['sleep', '60'],
  });

  // Assert
  assert.equal((await testbed.client()).host, host);
  assert.equal((await second.inspect()).State?.Running, true);
  assert.notEqual(second.id, first.id);
});

test('an engine that does not answer fails the first acquisition with Docker is required, and the connection failure as cause', async () => {
  // Arrange
  const testbed = new DockerTestbed({
    environment: {
      DOCKER_HOST: 'unix:///nonexistent/docker-test.sock',
      DOCKER_CONFIG: process.env.DOCKER_CONFIG,
    },
  });

  // Act
  const failure = await testbed.start({ Image: image }).then(
    () => assert.fail('the acquisition succeeded'),
    (error: unknown) => error,
  );

  // Assert
  assert.ok(Error.isError(failure));
  assert.equal(
    failure.message,
    'Docker is required for container-backed tests',
  );
  assert.ok(failure.cause instanceof ConnectionFailedError);
});

test('start pulls an image that the engine does not have', async () => {
  // Arrange: only this test uses this tag, so it can remove the image.
  const pulled = 'busybox:1.37.0-uclibc';
  const testbed = new DockerTestbed({ environment: process.env });
  const client = await testbed.client();
  await client.images.remove(pulled, { force: true });
  assert.equal(await client.images.inspect(pulled), undefined);
  try {
    // Act
    await using container = await testbed.start({
      Image: pulled,
      Cmd: ['sleep', '60'],
    });

    // Assert
    assert.equal(
      (await container.exec({ Cmd: ['true'] })).exitCode,
      0,
      'the container runs',
    );
    assert.notEqual(await client.images.inspect(pulled), undefined);
  } finally {
    await client.images.remove(pulled, { force: true });
  }
});

test('two processes that reuse one configuration get one server, which runs on after they exit, and a container with the name but not the configuration is refused', async () => {
  // Arrange
  const testbed = new DockerTestbed({ environment: process.env });
  const client = await testbed.client();
  const scope = randomUUID();
  const label = `dev.zukhruf.testing.verification=${scope}`;
  const body = {
    Image: image,
    Cmd: ['sh', '-c', 'while true; do nc -l -p 8080 < /dev/null; done'],
    Labels: { 'dev.zukhruf.testing.verification': scope },
  };
  const reuser = `
      import { DockerTestbed } from ${library};
      const testbed = new DockerTestbed({ environment: process.env });
      const server = await testbed.reuse(${JSON.stringify(body)}, { internalPort: 8080 });
      process.stdout.write(server.container.id);
    `;
  const reuse = async () => {
    const run = await new Command(
      process.execPath,
      ['--input-type=module', '--eval', reuser],
      { name: 'reuser', env: process.env, clock: globalThis },
    ).run();
    if (run.exitCode !== 0) throw new ExitError('reuser', run);
    return run;
  };
  try {
    // Act
    const [first, second] = await Promise.all([reuse(), reuse()]);

    // Assert
    assert.equal(first.stdout, second.stdout);
    const shared = await client.containers.find(first.stdout);
    assert.equal((await shared?.inspect())?.State?.Running, true);

    // Arrange: a container that has the name and other labels.
    const name = `zukhruf-testing-foreign-${scope}`;
    await using _foreign = await client.containers.create(
      {
        Image: image,
        Cmd: ['sleep', '60'],
        Labels: { 'dev.zukhruf.testing.verification': scope },
      },
      { name },
    );

    // Act + Assert
    await assert.rejects(
      testbed.reuse(body, { internalPort: 8080, name }),
      new Error(
        `Container ${name} does not match the shared test configuration`,
      ),
    );
  } finally {
    await removeLabelled(client, label);
  }
});

test('two processes that need one absent image at once build it once, and the other uses that image', async () => {
  // Arrange: each build tags its image also with a tag of its own process, so
  // the engine keeps a record of each build that ran.
  const testbed = new DockerTestbed({ environment: process.env });
  const client = await testbed.client();
  await client.images.pull('busybox:1.37.0');
  const repository = 'zukhruf-testing-build-verification';
  const scope = randomUUID();
  const tag = `${repository}:${scope}`;
  const own = (builder: number) => `${repository}:${scope}-${builder}`;
  const builder = (index: number) =>
    new Command(
      process.execPath,
      [
        '--input-type=module',
        '--eval',
        `
        import { once } from 'node:events';
        import { createInterface } from 'node:readline';
        import { DockerTestbed } from ${library};
        const testbed = new DockerTestbed({ environment: process.env });
        const docker = await testbed.client();
        console.log('ready');
        const go = createInterface({ input: process.stdin });
        await once(go, 'line');
        go.close();
        await testbed.image(${JSON.stringify(tag)}, (engine) =>
          engine.images.build(
            { files: [{ path: 'Dockerfile', data: 'FROM busybox:1.37.0\\nRUN true\\n' }] },
            { t: [${JSON.stringify(tag)}, ${JSON.stringify(own(index))}], labels: { 'dev.zukhruf.testing.verification': ${JSON.stringify(scope)} }, nocache: true },
          ),
        );
        console.log((await docker.images.inspect(${JSON.stringify(tag)}))?.Id);
        `,
      ],
      { name: `builder ${index}`, env: process.env, clock: globalThis },
    ).start({ stderr: 'inherit' });
  try {
    await using first = await builder(0);
    await using second = await builder(1);
    const builders = [first, second].map((child) => ({
      child,
      lines: child.lines()[Symbol.asyncIterator](),
    }));
    for (const { lines } of builders)
      assert.equal((await lines.next()).value, 'ready');

    // Act
    for (const { child } of builders) child.stdin.end('go\n');
    const seen = await Promise.all(
      builders.map(async ({ child, lines }) => {
        const { value } = await lines.next();
        assert.deepEqual(await child.ended, { exitCode: 0 });
        return value;
      }),
    );

    // Assert
    const built = (
      await Promise.all(
        [0, 1].map((index) => client.images.inspect(own(index))),
      )
    ).filter((image) => image !== undefined);
    assert.equal(built.length, 1, 'exactly one build ran');
    const image = (await client.images.inspect(tag))?.Id;
    assert.equal(image, built[0]?.Id);
    assert.deepEqual(seen, [image, image]);
  } finally {
    for (const reference of [tag, own(0), own(1)])
      await client.images.remove(reference, { force: true });
  }
});

test(
  'a caller that waits for an image another caller builds settles when its signal aborts, before that build ends (#6218)',
  { skip: proxyless },
  async (t) => {
    // Arrange: the waiter reaches the engine through a proxy, which aborts
    // the waiter's signal at its first look at the build lease after a wait
    // for that lease to go. The builder holds its build until the waiter has
    // settled, or until the waiter looks at the lease again after that abort,
    // so a waiter that ignores its signal ends with that build. The looks are
    // inspects: the proxy keeps an intercepted wait until the engine answers
    // it, and its disposal waits for that answer.
    const builder = new DockerTestbed({ environment: process.env });
    const client = await builder.client();
    await client.images.pull('busybox:1.37.0');
    const scope = randomUUID();
    const tag = `zukhruf-testing-build-verification:${scope}`;
    await using proxy = await EngineProxy.start(engine);
    const waiter = new DockerTestbed({
      environment: {
        ...process.env,
        DOCKER_CONTEXT: undefined,
        DOCKER_HOST: proxy.host,
      },
    });
    const controller = new AbortController();
    const ignored = Promise.withResolvers<void>();
    proxy.intercept('GET', /^\/containers\/[^/]+\/json$/, async ({ path }) => {
      const id = decodeURIComponent(path.split('/')[2] ?? '');
      const lease = await client.containers
        .find(id)
        .then((found) => found?.inspect())
        .catch((error: unknown) => {
          // The lease went between the find and the inspect.
          if (error instanceof ContainerNotFoundError) return undefined;
          throw error;
        });
      if (lease?.Config?.Labels?.[LEASE_LABEL] !== 'build') return;
      if (controller.signal.aborted) ignored.resolve();
      else if (
        proxy.requests.some(
          (request) =>
            request.method === 'POST' &&
            request.path === `/containers/${lease.Id}/wait`,
        )
      )
        controller.abort();
    });
    const events: string[] = [];
    const started = Promise.withResolvers<void>();
    const settled = Promise.withResolvers<void>();
    const building = builder.image(tag, async (docker) => {
      started.resolve();
      await Promise.race([
        settled.promise,
        ignored.promise,
        aborted(t.signal, docker),
      ]);
      await docker.images.build(
        { files: [{ path: 'Dockerfile', data: 'FROM busybox:1.37.0\n' }] },
        {
          t: tag,
          labels: { 'dev.zukhruf.testing.verification': scope },
        },
      );
      events.push('build ended');
    });
    try {
      await started.promise;

      // Act
      const outcome = await waiter
        .image(tag, () => assert.fail('the waiter builds no image'), {
          signal: controller.signal,
        })
        .then(
          () => 'resolved',
          (error: unknown) => (Error.isError(error) ? error.name : error),
        );
      events.push('waiter settled');
      settled.resolve();
      await building;

      // Assert
      assert.deepEqual(events, ['waiter settled', 'build ended']);
      assert.equal(outcome, 'AbortError');
    } finally {
      settled.resolve();
      await building.catch(() => undefined);
      await client.images.remove(tag, { force: true });
    }
  },
);

test(
  'a test process of a run on an ssh:// engine starts no ssh process: its engine calls and an exec go through the run’s connection (ADR 0024)',
  {
    skip: engine.startsWith('ssh://')
      ? false
      : `the current context selects ${engine}, not an ssh:// engine`,
  },
  async () => {
    // Arrange: a process that creates a container and runs an exec in it.
    await using child = await new Command(
      process.execPath,
      [
        '--input-type=module',
        '--eval',
        `
        import { DockerTestbed } from ${library};
        const testbed = new DockerTestbed({ environment: process.env });
        const container = await testbed.start({ Image: ${JSON.stringify(image)}, Cmd: ['sleep', '120'] });
        await container.exec({ Cmd: ['true'] });
        console.log(container.id);
        setInterval(() => {}, 1_000);
        `,
      ],
      { name: 'test process', env: process.env, clock: globalThis },
    ).start({ stdin: 'ignore', stderr: 'inherit' });
    const testbed = new DockerTestbed({ environment: process.env });
    const client = await testbed.client();
    const { value: line } = await child.lines()[Symbol.asyncIterator]().next();

    // Act
    const children = await new Command('ps', ['-Ao', 'pid=,ppid=,comm='], {
      env: process.env,
      clock: globalThis,
    }).run();
    if (children.exitCode !== 0) throw new ExitError('ps', children);

    // Assert
    const ssh = children.stdout.split('\n').filter((row) => {
      const [, ppid, command] = row.trim().split(/\s+/);
      return Number(ppid) === child.pid && command?.endsWith('ssh');
    });
    assert.deepEqual(ssh, []);
    await (
      await client.containers.find(String(line))
    )?.remove({
      force: true,
      v: true,
    });
  },
);

test('a wait strategy that never settles, and ignores its signal, rejects at its startup time limit', async () => {
  // Arrange
  const testbed = new DockerTestbed({ environment: process.env });

  // Act, Assert
  await assert.rejects(
    testbed.serve(
      { Image: 'alpine:latest', Cmd: ['sleep', '600'] },
      {
        internalPort: 80,
        wait: {
          until: () => new Promise<void>(() => {}),
          timeout: 1000,
        },
      },
    ),
    (error: unknown) =>
      Error.isError(error) &&
      /was not ready within 1000 ms/.test(String(error.cause)),
  );
});

test('start with a wait resolves when the container is ready', async () => {
  // Arrange
  const testbed = new DockerTestbed({ environment: process.env });

  // Act
  await using container = await testbed.start(
    {
      Image: 'alpine:latest',
      Cmd: ['sh', '-c', 'sleep 1; echo ready; sleep 600'],
    },
    { wait: { until: forLogMessage('ready'), timeout: 30_000 } },
  );

  // Assert
  assert.match((await container.logs()).stdout, /ready/);
});

test('start with a wait rejects with the exit code and output of a container that exits first, and removes it', async () => {
  // Arrange
  const testbed = new DockerTestbed({ environment: process.env });
  const client = await testbed.client();
  const name = `zukhruf-testing-start-${randomUUID()}`;

  // Act
  await assert.rejects(
    testbed.start(
      { Image: 'alpine:latest', Cmd: ['sh', '-c', 'echo bye; exit 3'] },
      { name, wait: { until: forLogMessage('ready'), timeout: 30_000 } },
    ),
    /exited with code 3 before it was ready:\nbye/,
  );

  // Assert
  assert.equal(await client.containers.find(name), undefined);
});

test('a wait strategy that rejects once its container stopped gets the exit of the container, not its own error (#4913)', async (t) => {
  // Arrange: the strategy rejects as soon as the engine says that the
  // container stopped, which can come before the end of the attach.
  const testbed = new DockerTestbed({ environment: process.env });

  // Act, Assert
  await assert.rejects(
    testbed.serve(
      {
        Image: 'alpine:latest',
        Cmd: ['sh', '-c', 'sleep 1; echo bye; exit 3'],
      },
      {
        internalPort: 80,
        wait: {
          until: async ({ container }) => {
            await container.wait({
              condition: 'not-running',
              signal: t.signal,
            });
            throw new Error('the server stopped');
          },
          timeout: 30_000,
        },
      },
    ),
    (error: unknown) =>
      Error.isError(error) &&
      /exited with code 3 before it was ready:\nbye/.test(String(error.cause)),
  );
});
