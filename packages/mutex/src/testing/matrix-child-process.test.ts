import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { chmod } from 'node:fs/promises';
import type { IncomingMessage } from 'node:http';
import { get } from 'node:https';
import { type Socket, connect, createServer } from 'node:net';
import { type TestContext, test } from 'node:test';
import { connect as connectTls } from 'node:tls';

import { type Container, Docker } from '@zukhruf/docker';
import { NodeCommand } from '@zukhruf/process';
import { waitFor } from '@zukhruf/testing/async';
import { DockerTestbed, forLogMessage } from '@zukhruf/testing/docker';

import { mutexUrl } from './module-urls.ts';
import {
  dockerImage,
  dockerNamespaceLabel,
  subject as dockerSubject,
} from './subjects/docker-engine.ts';

const memoryUrl = new URL('./subjects/memory.ts', import.meta.url);
const dockerUrl = new URL('./subjects/docker-engine.ts', import.meta.url);
const processUrl = import.meta.resolve('@zukhruf/process');

/** Whether the process `pid` still runs. EPERM means the OS gave the pid to a process of another user. */
const isRunning = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (
      Error.isError(error) &&
      'code' in error &&
      (error.code === 'ESRCH' || error.code === 'EPERM')
    )
      return false;
    throw error;
  }
};

test('a matrix child exits when its test process is killed', async (t) => {
  // Arrange: a test process starts a matrix child that grants a key again and again.
  // The matrix child must grant.
  await using testProcess = await new NodeCommand(
    `
				import { NodeCommand } from ${JSON.stringify(processUrl)};

				const child = await new NodeCommand(\`
					import { setTimeout as delay } from 'node:timers/promises';
					import { Mutex } from ${JSON.stringify(mutexUrl.href)};
					import { openInProcess } from ${JSON.stringify(memoryUrl.href)};

					const mutex = new Mutex(openInProcess());
					await mutex.acquire('report:daily', async () => {});
					process.send({ type: 'granted' });
					for (;;) {
						await mutex.acquire('report:daily', async () => {});
						await delay(10);
					}
				\`, { name: 'child', env: process.env, clock: globalThis }).start({
					ready: { message: 'granted' },
				});
				process.send({ type: 'granting', pid: child.process.pid });
			`,
    { name: 'test process', env: process.env, clock: globalThis },
  ).start({ ready: { message: 'granting' }, signal: t.signal });
  const pid = Number(
    testProcess.messages.find((message) => message.type === 'granting')?.pid,
  );
  try {
    // Act
    testProcess.process.signal('SIGKILL');
    await testProcess.process.ended;

    // Assert
    await waitFor(
      () =>
        assert.ok(
          !isRunning(pid),
          'The matrix child must exit when its test process is killed',
        ),
      { signal: t.signal },
    );
  } finally {
    if (isRunning(pid)) process.kill(pid, 'SIGKILL');
  }
});

test('a matrix child that opens the DockerEngineStore holds the reaper of its run', async (t) => {
  // Arrange
  const store = dockerSubject;
  await using fixture = await store.fixture(process.env);
  await using host = await store.open(fixture.location);

  // Act
  // The matrix child must start.
  await using child = await new NodeCommand(
    `
				import { openInProcess } from ${JSON.stringify(dockerUrl.href)};

				const store = openInProcess(${JSON.stringify(fixture.location)});
				process.send({ type: 'started' });
				// A call waits for the store, which holds the run's reaper first.
				await store.isHeld('report:daily');
				process.send({ type: 'held' });
				setInterval(() => {}, 1000);
			`,
    { name: 'child', env: process.env, clock: globalThis },
  ).start({
    ready: { message: 'started' },
    admit: (child) => store.process.admit(host, child),
    signal: t.signal,
  });

  // Assert
  // The disposal stops the child: a stop during its take of the hold would
  // leave the run's reaper created.
  // The matrix child must hold the run's reaper.
  await child.next('held', { signal: t.signal });
});

/** A docker-in-docker engine of this run, and a client of it through a unix socket of this machine. */
interface SecondEngine extends AsyncDisposable {
  client: Docker;
  /** The `unix://` host of the relay. */
  host: string;
}

/**
 * The TLS options of a client of a docker:dind engine: the client
 * certificate that its entrypoint writes to /certs/client before it starts
 * dockerd, read through the Engine API, and `docker`, a name of the server
 * certificate, which does not name the address of the engine's host.
 */
async function dindClient(
  container: Container,
): Promise<{ ca: string; cert: string; key: string; servername: string }> {
  const [ca = '', cert = '', key = ''] = await Promise.all(
    ['ca', 'cert', 'key'].map(async (name) => {
      const read = await container.exec({
        Cmd: ['cat', `/certs/client/${name}.pem`],
      });
      if (read.exitCode !== 0)
        throw new Error(`cat ${name}.pem exited with ${read.exitCode}`);
      return read.stdout;
    }),
  );
  return { ca, cert, key, servername: 'docker' };
}

/**
 * A docker-in-docker engine, created by this run's testbed, and a unix
 * socket at `relay` on this machine that relays to its TCP port over TLS.
 * The testbed publishes that port on the address of the engine's host only
 * (@zukhruf/testing ADR 0049), and the port takes only a client with the
 * certificate of the engine.
 */
async function secondEngine(relay: string): Promise<SecondEngine> {
  await using stack = new AsyncDisposableStack();
  const service = stack.use(
    await new DockerTestbed({ environment: process.env }).serve(
      // The image's command: the entrypoint makes the certificates of its
      // TLS, and dockerd listens on /var/run/docker.sock and on 2376 with them.
      { Image: 'docker:28.5.2-dind', HostConfig: { Privileged: true } },
      {
        internalPort: 2376,
        // dockerd logs `API listen on <address>` right before it serves the
        // listener, after the daemon and its routes are ready (moby
        // v28.5.2 cmd/dockerd/daemon.go).
        wait: {
          until: async (service, signal) => {
            await forLogMessage(/API listen on \S*:2376/)(service, signal);
            const tls = await dindClient(service.container);
            const { statusCode } = await new Promise<IncomingMessage>(
              (resolve, reject) => {
                get(
                  {
                    host: service.host,
                    port: service.port,
                    path: '/_ping',
                    agent: false,
                    ...tls,
                  },
                  (response) => resolve(response.resume()),
                ).once('error', reject);
              },
            );
            if (statusCode !== 200)
              throw new Error(`The ping answered ${statusCode}`);
          },
          timeout: 60_000,
        },
      },
    ),
  );
  const tls = await dindClient(service.container);
  const connections = new Set<Socket>();
  // Half-open: a client ends its input of an attach before the engine sent the
  // output, which a relay that closes both ways at that end loses.
  const server = createServer({ allowHalfOpen: true }, (client) => {
    // A TLS socket takes the half-open of the socket that it wraps.
    const upstream = connectTls({
      socket: connect({
        port: service.port,
        host: service.host,
        allowHalfOpen: true,
      }),
      ...tls,
    });
    for (const socket of [client, upstream]) {
      connections.add(socket);
      socket.on('close', () => connections.delete(socket));
    }
    client.pipe(upstream).pipe(client);
    client.on('error', () => upstream.destroy());
    upstream.on('error', () => client.destroy());
  });
  server.listen(relay);
  await once(server, 'listening');
  stack.defer(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        for (const socket of connections) socket.destroy();
      }),
  );
  await chmod(relay, 0o600);
  const host = `unix://${relay}`;
  const client = stack.use(
    await Docker.connect({
      clock: globalThis,
      environment: { DOCKER_HOST: host },
    }),
  );
  // Platform setup that no product operation exposes: the second engine starts
  // with no image, and a pull from Docker Hub inside it in each test is slow
  // and meets the rate limit of Docker Hub. The engine of this process has
  // each image that the store and the run's reaper use there, or pulls it
  // once, and loads it into the second engine. docker:28.5.2-cli is the
  // REAPER_IMAGE of @zukhruf/testing and busybox:1.37.0 the LEASE_IMAGE of the
  // lease of its owner; the package exports neither. The
  // docker CLI copies the images on the engine's host, in a container in the
  // network of the second engine, so the images do not go to this machine and
  // back: from a remote engine, that took about 24 s of each test over the
  // link.
  await using ambient = await Docker.connect({
    clock: globalThis,
    environment: process.env,
  });
  const images = ['docker:28.5.2-cli', 'busybox:1.37.0', dockerImage];
  for (const image of images) {
    if ((await ambient.images.inspect(image)) === undefined) {
      await ambient.images.pull(image);
    }
  }
  const copied = await ambient.containers.run({
    Image: 'docker:28.5.2-cli',
    Entrypoint: [
      'sh',
      '-c',
      'tls=$(mktemp -d) && printf %s "$CA" > "$tls/ca.pem" && printf %s "$CERT" > "$tls/cert.pem" && printf %s "$KEY" > "$tls/key.pem" && docker save "$@" | docker --host tcp://127.0.0.1:2376 --tlsverify --tlscacert "$tls/ca.pem" --tlscert "$tls/cert.pem" --tlskey "$tls/key.pem" load',
      'sh',
    ],
    Cmd: images,
    Env: [`CA=${tls.ca}`, `CERT=${tls.cert}`, `KEY=${tls.key}`],
    HostConfig: {
      Binds: ['/var/run/docker.sock:/var/run/docker.sock'],
      NetworkMode: `container:${service.container.id}`,
    },
  });
  assert.equal(copied.exitCode, 0, copied.stderr);
  const owned = stack.move();
  return {
    client,
    host,
    [Symbol.asyncDispose]: () => owned.disposeAsync(),
  };
}

/** A path of a unix socket that fits the 104 bytes of macOS. */
const shortSocket = () => `/tmp/zt-${randomUUID().slice(0, 8)}.sock`;

/**
 * Runs `source` in a matrix child with a fixture on a second engine, whose
 * location is `location` in its scope. The claims of the store must be on that
 * engine, not on the engine that this process's environment selects, and what
 * has the labels of a claim there must go once the child is killed. A claim
 * ends with its process by itself, so a volume with these labels tells that
 * the reaper of the child is on that engine too. The child inherits the
 * environment of this process, and the location's DOCKER_HOST wins over it.
 */
async function onSecondEngine(
  t: TestContext,
  source: (location: string) => string,
): Promise<void> {
  await using second = await secondEngine(shortSocket());
  await using ambient = await Docker.connect({
    clock: globalThis,
    environment: process.env,
  });
  await using fixture = await dockerSubject.fixture({
    ...process.env,
    DOCKER_HOST: second.host,
  });

  // The matrix child must acquire a key.
  await using child = await new NodeCommand(source(fixture.location), {
    name: 'child',
    env: process.env,
    clock: globalThis,
  }).start({ ready: { message: 'acquired' }, signal: t.signal });

  // The second engine is this test's alone: each claim on it is the child's.
  const [claim] = await second.client.containers.list({
    filters: { label: [dockerNamespaceLabel] },
  });
  assert.ok(claim, 'the claim is on the second engine');
  const claims = `${dockerNamespaceLabel}=${claim.Labels?.[dockerNamespaceLabel]}`;
  assert.deepEqual(
    await ambient.containers.list({ all: true, filters: { label: [claims] } }),
    [],
  );
  const { name: volume } = await second.client.volumes.create({
    Labels: claim.Labels ?? {},
  });

  child.process.signal('SIGKILL');
  await child.process.ended;

  await waitFor(
    async () =>
      assert.equal(await second.client.volumes.find(volume), undefined),
    { signal: t.signal, interval: 200 },
  );
}

test('a matrix child that opens the DockerEngineStore of a fixture on a second engine creates its claims on that engine, where what has their labels goes once the child is killed', async (t) => {
  await onSecondEngine(
    t,
    (location) => `
				import { openInProcess } from ${JSON.stringify(dockerUrl.href)};

				const store = openInProcess(${JSON.stringify(location)});
				await store.acquire('report:daily');
				process.send({ type: 'acquired' });
				setInterval(() => {}, 1000);
			`,
  );
});

test('a matrix child that opens the partitionable DockerEngineStore of a fixture on a second engine creates its claims on that engine, where what has their labels goes once the child is killed', async (t) => {
  await onSecondEngine(
    t,
    (location) => `
				import { partitionable } from ${JSON.stringify(dockerUrl.href)};

				const { store } = await partitionable.partitionable(${JSON.stringify(location)}, globalThis);
				await store.acquire('report:daily');
				process.send({ type: 'acquired' });
				setInterval(() => {}, 1000);
			`,
  );
});
