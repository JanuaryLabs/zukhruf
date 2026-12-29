import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir } from 'node:fs/promises';
import { type Socket, connect as connectSocket, createServer } from 'node:net';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { describe } from 'node:test';

import { Latch } from '@zukhruf/async';
import {
  ClientDisposedError,
  ConnectionFailedError,
  Docker,
} from '@zukhruf/docker';
import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';
import { Command } from '@zukhruf/process';

import { DockerLeases, LeaseLostError, NameTakenError } from './index.ts';

const IMAGE = 'busybox:1.37.0';
const TEST_LABEL = 'dev.zukhruf.docker-lease.test';

/** Why a test with a relay cannot run: the relay needs an engine on a Unix socket. */
const skip = await (async () => {
  await using docker = await Docker.connect({
    clock: globalThis,
    environment: process.env,
  });
  return docker.host.startsWith('unix://')
    ? false
    : `the engine ${docker.host} has no Unix socket here`;
})();

/** One test's client of the shared engine, or of the engine at `host`. Its label and its names are its own, and its disposal removes what has the label. */
async function engine(signal: AbortSignal, host?: string) {
  const docker = await Docker.connect({
    clock: globalThis,
    ...(host === undefined ? { environment: process.env } : { host }),
    signal,
  });
  if ((await docker.images.inspect(IMAGE, { signal })) === undefined)
    await docker.images.pull(IMAGE, { signal });
  const run = randomUUID();
  const labels = { [TEST_LABEL]: run };
  const containers = () =>
    docker.containers.list({
      all: true,
      filters: { label: [`${TEST_LABEL}=${run}`] },
    });
  return {
    docker,
    run,
    labels,
    name: `zukhruf-lease-test-${run}`,
    leases: new DockerLeases({ docker, image: IMAGE, labels }),
    containers,
    async [Symbol.asyncDispose]() {
      for (const { Id } of await containers())
        await (
          await docker.containers.find(Id)
        )?.remove({ force: true, v: true });
      await docker[Symbol.asyncDispose]();
    },
  };
}

/** The variables that select the engine of this test run, and the options of its Node.js. */
const CHILD_VARIABLES = Object.fromEntries(
  [
    'HOME',
    'DOCKER_HOST',
    'DOCKER_CONTEXT',
    'DOCKER_CONFIG',
    'NODE_OPTIONS',
  ].flatMap((key) => {
    const value = process.env[key];
    return value === undefined ? [] : [[key, value]];
  }),
);

/** Starts a process that has `leases` and `name`, and runs `body`. */
function owner(
  body: string,
  { name, labels }: { name: string; labels: Record<string, string> },
  signal: AbortSignal,
  environment: Record<string, string> = {},
) {
  const program = `
    import { Docker } from ${JSON.stringify(import.meta.resolve('@zukhruf/docker'))};
    import { DockerLeases } from ${JSON.stringify(new URL('./index.ts', import.meta.url).href)};
    const docker = await Docker.connect({ clock: globalThis, environment: process.env });
    const leases = new DockerLeases({ docker, image: ${JSON.stringify(IMAGE)}, labels: ${JSON.stringify(labels)} });
    const name = ${JSON.stringify(name)};
    ${body}`;
  return new Command(
    process.execPath,
    ['--input-type=module', '--eval', program],
    {
      name: 'the owner',
      env: { ...CHILD_VARIABLES, ...environment },
      clock: globalThis,
    },
  ).start({ stderr: 'inherit', signal });
}

/** The next line that a process writes. */
async function nextLine(lines: AsyncIterator<string>): Promise<string> {
  const next = await lines.next();
  assert.ok(!next.done, 'the process ended with no line');
  return next.value;
}

/** Waits until `count` containers of the test run. */
async function running(
  {
    containers,
  }: { containers: () => Promise<{ State?: string | undefined }[]> },
  count: number,
  signal: AbortSignal,
) {
  for (;;) {
    signal.throwIfAborted();
    const list = await containers();
    if (list.filter(({ State }) => State === 'running').length === count)
      return;
  }
}

/** Waits until the test has no other containers than `ids`. */
async function left(
  { containers }: { containers: () => Promise<{ Id: string }[]> },
  ids: readonly string[],
  signal: AbortSignal,
) {
  while ((await containers()).some(({ Id }) => !ids.includes(Id)))
    signal.throwIfAborted();
  assert.deepEqual(
    (await containers()).map(({ Id }) => Id),
    ids,
  );
}

const START = /^POST \S*\/containers\/\w+\/start/;

/** The request that a call sends before it looks at an owner and waits for its end. */
const WAITS = /^GET \S*\/events\?/;

/**
 * A relay to the engine's Unix socket. `seen` gives the first request that
 * `pattern` matches: once the engine has it, or while the relay keeps back
 * that request or its answer until `pass()`.
 */
async function relayTo(
  engineHost: string,
  directory: string,
  pattern: RegExp,
  {
    hold,
    rewrite = (chunk) => chunk,
  }: {
    hold?: 'request' | 'answer';
    /** Changes what the engine answers, with the same length. */
    rewrite?: (chunk: Buffer) => Buffer;
  } = {},
) {
  const requests: string[] = [];
  const written = new PassThrough({ objectMode: true });
  const output: AsyncIterable<Buffer> = written;
  const seen = Promise.withResolvers<string>();
  const passed = new Latch();
  const sockets = new Set<Socket>();
  const silenced = new AbortController();
  /** The clients of the matched requests. */
  const cuts = new Set<Socket>();
  const server = createServer((client) => {
    const target = connectSocket(new URL(engineHost).pathname);
    for (const socket of [client, target]) {
      sockets.add(socket);
      socket.on('error', () => {
        client.destroy();
        target.destroy();
      });
    }
    let matched: string | undefined;
    target.on('data', (answer: Buffer) => {
      if (silenced.signal.aborted) return;
      const chunk = rewrite(answer);
      if (matched !== undefined) written.write(chunk);
      if (matched === undefined || hold !== 'answer') {
        client.write(chunk);
        return;
      }
      seen.resolve(matched);
      void passed.wait().then(() => client.write(chunk));
    });
    target.on('end', () => {
      if (silenced.signal.aborted) return;
      if (matched !== undefined && hold === 'answer')
        void passed.wait().then(() => client.end());
      else client.end();
    });
    client.on('data', (chunk: Buffer) => {
      if (silenced.signal.aborted) return;
      const request = chunk.toString('latin1').split('\r\n', 1)[0] ?? '';
      if (/ HTTP\/1\.1$/.test(request)) requests.push(request);
      if (matched !== undefined || !pattern.test(request)) {
        target.write(chunk);
        return;
      }
      matched = request;
      cuts.add(client);
      if (hold === 'request') {
        seen.resolve(request);
        void passed.wait().then(() => target.write(chunk));
      } else
        target.write(chunk, () => {
          if (hold === undefined) seen.resolve(request);
        });
    });
    client.on('end', () => {
      target.end();
    });
  });
  await mkdir(directory, { recursive: true });
  const path = join(directory, 'engine.sock');
  server.listen(path);
  await once(server, 'listening');
  return {
    host: `unix://${path}`,
    seen: seen.promise,
    /** The first line of each request until now. */
    requests,
    /** Each piece that the engine sent on the connection of the matched request. */
    output,
    pass: () => passed.open(),
    /** Ends the connections of the matched requests. */
    cut: () => {
      for (const client of cuts) client.destroy();
    },
    /** From now on, no byte passes, and no connection ends: an engine that stopped answering. */
    silence: () => silenced.abort(),
    async [Symbol.asyncDispose]() {
      const closed = once(server, 'close');
      server.close();
      passed.open();
      for (const socket of sockets) socket.destroy();
      await closed;
    },
  };
}

/** The leases of a client that reaches the engine through a relay. */
async function through(
  relay: { host: string },
  { labels }: { labels: Record<string, string> },
) {
  const docker = await Docker.connect({
    clock: globalThis,
    host: relay.host,
  });
  return {
    leases: new DockerLeases({ docker, image: IMAGE, labels }),
    [Symbol.asyncDispose]: () => docker[Symbol.asyncDispose](),
  };
}

const CREATE = /^POST \S*\/containers\/create/;
const ATTACH = /^POST \S*\/attach/;
const EXEC_CREATE = /^POST \S*\/containers\/\w+\/exec /;
const RENAME = /^POST \S*\/rename\?/;
const startedContainer = (request: string) =>
  /\/containers\/(\w+)\//.exec(request)?.[1] ?? '';

const DIND_IMAGE = 'docker:29.9.3-dind';

/** Why a test with a restart of the engine cannot run: it reaches the socket of an engine in a container through a folder. */
const skipRestart =
  skip === false && process.platform !== 'linux'
    ? 'a folder of this machine does not share a socket with a container'
    : skip;

/** A dockerd with live-restore in a container of its own. `kill()` ends only the daemon, and the containers on it run on. */
async function restartableEngine(
  { docker, labels }: { docker: Docker; labels: Record<string, string> },
  directory: string,
  signal: AbortSignal,
) {
  if ((await docker.images.inspect(DIND_IMAGE, { signal })) === undefined)
    await docker.images.pull(DIND_IMAGE, { signal });
  await mkdir(directory, { recursive: true });
  const container = await docker.containers.create({
    Image: DIND_IMAGE,
    Entrypoint: ['sleep'],
    Cmd: ['infinity'],
    Labels: labels,
    // Init collects the killed daemon, else its pid stays.
    HostConfig: {
      Privileged: true,
      Init: true,
      Binds: [`${directory}:/engine`],
    },
  });
  await container.start();
  const run = async (script: string) => {
    const { exitCode, output } = await container.exec(
      { Cmd: ['sh', '-c', script] },
      { signal },
    );
    assert.equal(exitCode, 0, output);
  };
  const host = `unix://${join(directory, 'docker.sock')}`;
  const boot = () =>
    run(`
      dockerd --live-restore --group ${process.getgid?.() ?? 0} --pidfile /run/engine.pid --host unix:///engine/docker.sock > /tmp/engine.log 2>&1 &
      until docker --host unix:///engine/docker.sock info > /dev/null 2>&1; do
        kill -0 $! || { cat /tmp/engine.log; exit 1; }
        sleep 0.1
      done`);
  await boot();
  {
    await using inner = await Docker.connect({ clock: globalThis, host });
    await inner.images.load(await docker.images.save([IMAGE]));
  }
  return {
    host,
    boot,
    kill: () =>
      run(`
        pid=$(cat /run/engine.pid)
        kill -9 $pid
        while kill -0 $pid 2> /dev/null; do sleep 0.05; done
        rm -f /run/engine.pid`),
  };
}

describe('the end of an owner', () => {
  test('a SIGKILL of the owner leaves neither its lease nor its named lease, and the name is free', async (t) => {
    // Arrange
    await using scene = await engine(t.signal);
    await using child = await owner(
      `await leases.hold(); await leases.acquire(name); console.log('held');
       await new Promise((resolve) => process.stdin.resume().on('end', resolve));`,
      scene,
      t.signal,
    );
    await child.lines()[Symbol.asyncIterator]().next();
    assert.equal((await scene.containers()).length, 2);

    // Act
    child.signal('SIGKILL');
    await child.ended;
    await left(scene, [], t.signal);

    // Assert
    assert.equal(await scene.docker.containers.find(scene.name), undefined);
    await using next = await scene.leases.tryAcquire(scene.name, {
      signal: t.signal,
    });
    assert.ok(next);
  });

  test(
    'a SIGKILL of the owner before the create of the exec leaves nothing',
    { skip },
    async (t) => {
      // Arrange
      await using scene = await engine(t.signal);
      await using scratch = await new TemporaryFiles().directory(
        'docker-lease-',
      );
      await using relay = await relayTo(
        scene.docker.host,
        scratch.path,
        EXEC_CREATE,
        { hold: 'answer' },
      );
      await using child = await owner(
        'await leases.acquire(name);',
        scene,
        t.signal,
        { DOCKER_HOST: relay.host },
      );
      await relay.seen;
      await running(scene, 1, t.signal);

      // Act
      child.signal('SIGKILL');
      await child.ended;

      // Assert
      await left(scene, [], t.signal);
    },
  );

  test('a process that holds a lease and does not dispose it exits by itself, and leaves nothing', async (t) => {
    // Arrange
    await using scene = await engine(t.signal);

    // Act
    await using child = await owner(
      'console.log((await leases.hold()).id);',
      scene,
      t.signal,
    );
    const id = await nextLine(child.lines()[Symbol.asyncIterator]());
    const end = await child.ended;

    // Assert
    assert.equal(end.exitCode, 0);
    assert.equal(typeof id, 'string');
    await left(scene, [], t.signal);
  });
});

describe('a name', () => {
  test('is with one of five rivals at a time', async (t) => {
    // Arrange
    await using scene = await engine(t.signal);
    let inside = 0;
    let most = 0;
    const rival = async () => {
      for (let turn = 0; turn < 3; turn++) {
        await using _lease = await scene.leases.acquire(scene.name, {
          signal: t.signal,
        });
        inside += 1;
        most = Math.max(most, inside);
        await scene.docker.info();
        inside -= 1;
      }
    };

    // Act
    await Promise.all(Array.from({ length: 5 }, rival));

    // Assert
    assert.equal(most, 1);
    assert.deepEqual(await scene.containers(), []);
  });

  test('of a container that is no lease rejects each call with NameTakenError, and the container stays', async (t) => {
    // Arrange
    await using scene = await engine(t.signal);
    const stranger = await scene.docker.containers.create(
      { Image: IMAGE, Cmd: ['true'], Labels: scene.labels },
      { name: scene.name },
    );
    const { signal } = t;

    // Act
    const calls = await Promise.allSettled([
      scene.leases.acquire(scene.name, { signal }),
      scene.leases.tryAcquire(scene.name, { signal }),
      scene.leases.released(scene.name, { signal }),
    ]);

    // Assert
    for (const call of calls) {
      assert.equal(call.status, 'rejected');
      assert.ok(call.reason instanceof NameTakenError);
      assert.equal(call.reason.takenName, scene.name);
      assert.equal(call.reason.container, stranger.id);
      // Another package gives this error for a name that no lease has.
      assert.match(call.reason.message, /belongs to something else/);
    }
    await left(scene, [stranger.id], t.signal);
  });

  test('is held while its owner lives, and not before or after', async (t) => {
    // Arrange
    await using scene = await engine(t.signal);
    const { leases, name } = scene;
    const before = await leases.isHeld(name);
    const lease = await leases.acquire(name);

    // Act
    const during = [await leases.isHeld(name), await lease.isHeld()];
    await lease[Symbol.asyncDispose]();
    const after = [await leases.isHeld(name), await lease.isHeld()];

    // Assert
    assert.equal(before, false);
    assert.deepEqual(during, [true, true]);
    assert.deepEqual(after, [false, false]);
  });

  test('that a living owner has rejects a waiter whose events the engine ends, and the owner keeps it', async (t) => {
    // Arrange
    await using scene = await engine(t.signal);
    await using scratch = await new TemporaryFiles().directory('docker-lease-');
    await using relay = await relayTo(scene.docker.host, scratch.path, WAITS);
    await using other = await through(relay, scene);
    await using lease = await scene.leases.acquire(scene.name);
    const waiting = other.leases.acquire(scene.name, { signal: t.signal });
    // The engine answered, so the client does not send the request again.
    await relay.output[Symbol.asyncIterator]().next();

    // Act
    relay.cut();

    // Assert
    await assert.rejects(waiting, /events of the engine ended/);
    assert.equal(await lease.isHeld(), true);
  });

  test('goes to one of two tryAcquire calls, and the other leaves no container', async (t) => {
    // Arrange
    await using scene = await engine(t.signal);

    // Act
    const taken = await Promise.all([
      scene.leases.tryAcquire(scene.name),
      scene.leases.tryAcquire(scene.name),
    ]);

    // Assert
    const [winner, ...others] = taken.filter((lease) => lease !== undefined);
    assert.ok(winner);
    assert.deepEqual(others, []);
    await left(scene, [winner.id], t.signal);
  });

  test(
    'is released at the end of its lease, and at once when nobody has it',
    { skip },
    async (t) => {
      // Arrange
      await using scene = await engine(t.signal);
      await using scratch = await new TemporaryFiles().directory(
        'docker-lease-',
      );
      await using relay = await relayTo(scene.docker.host, scratch.path, WAITS);
      await using other = await through(relay, scene);
      const lease = await scene.leases.acquire(scene.name);
      let released = false;
      const waiting = other.leases
        .released(scene.name, { signal: t.signal })
        .then(() => (released = true));
      await relay.seen;
      const early = released;

      // Act
      await lease[Symbol.asyncDispose]();
      await waiting;
      await other.leases.released(scene.name, { signal: t.signal });

      // Assert
      assert.equal(early, false);
      assert.deepEqual(await scene.containers(), []);
    },
  );

  test(
    'of a lease that no exec holds is not free while its container runs',
    { skip },
    async (t) => {
      // Arrange: the value of its label says that something else than an exec holds it.
      await using scene = await engine(t.signal);
      await using scratch = await new TemporaryFiles().directory(
        'docker-lease-',
      );
      await using relay = await relayTo(scene.docker.host, scratch.path, WAITS);
      await using other = await through(relay, scene);
      const container = await scene.docker.containers.create(
        {
          Image: IMAGE,
          Cmd: ['sleep', 'infinity'],
          Labels: { ...scene.labels, 'dev.zukhruf.docker-lease': '' },
          HostConfig: { AutoRemove: true },
        },
        { name: scene.name },
      );
      await container.start();

      // Act
      const tried = await scene.leases.tryAcquire(scene.name);
      const waiting = other.leases.acquire(scene.name, { signal: t.signal });
      // A waiter that fails, or that has the name too early, shows it here.
      await Promise.race([relay.seen, waiting]);
      // Two whole tries on the client of the waiter, so its own look is done.
      for (const _try of [1, 2])
        assert.equal(await other.leases.tryAcquire(scene.name), undefined);
      const early = (await container.inspect()).State?.Running;
      // Only a removal by force ends a container that runs. After the kill, one
      // can come: the engine removes the container then too, and a removal that
      // meets another one ends with force.
      const forced = relay.requests.filter(
        (line) =>
          line.startsWith('DELETE ') &&
          line.includes(container.id) &&
          line.includes('force=true'),
      );
      await container.kill();
      await using lease = await waiting;

      // Assert
      assert.equal(tried, undefined);
      assert.equal(early, true);
      assert.deepEqual(forced, []);
      assert.equal(lease.signal.aborted, false);
    },
  );

  test(
    'is refused on an engine that lists no exec in an inspect, and a lease with no name is not',
    { skip },
    async (t) => {
      // Arrange
      await using scene = await engine(t.signal);
      await using scratch = await new TemporaryFiles().directory(
        'docker-lease-',
      );
      await using relay = await relayTo(
        scene.docker.host,
        scratch.path,
        RENAME,
        {
          rewrite: (chunk) =>
            Buffer.from(
              chunk
                .toString('latin1')
                .replace(/"ExecIDs":\["\w+"\]/, (field) =>
                  '"ExecIDs":null'.padEnd(field.length),
                ),
              'latin1',
            ),
        },
      );
      await using other = await through(relay, scene);
      const { signal } = t;

      // Act
      const calls = await Promise.allSettled([
        other.leases.acquire(scene.name, { signal }),
        other.leases.tryAcquire(scene.name, { signal }),
      ]);
      await using held = await other.leases.hold({ signal });

      // Assert
      for (const call of calls) {
        assert.equal(call.status, 'rejected');
        assert.match(String(call.reason), /does not list the execs/);
      }
      await left(scene, [held.id], t.signal);
      assert.equal(held.signal.aborted, false);
    },
  );

  test(
    'stays with a living owner when an answer leaves the execs out',
    { skip },
    async (t) => {
      // Arrange
      await using scene = await engine(t.signal);
      await using scratch = await new TemporaryFiles().directory(
        'docker-lease-',
      );
      await using relay = await relayTo(
        scene.docker.host,
        scratch.path,
        RENAME,
        {
          rewrite: (chunk) =>
            Buffer.from(
              chunk.toString('latin1').replace('"ExecIDs"', '"Unknown"'),
              'latin1',
            ),
        },
      );
      await using other = await through(relay, scene);
      await using lease = await scene.leases.acquire(scene.name);

      // Act
      const tried = await other.leases.tryAcquire(scene.name);

      // Assert
      assert.equal(tried, undefined);
      assert.equal(lease.signal.aborted, false);
      await left(scene, [lease.id], t.signal);
    },
  );
});

describe('a lease', () => {
  test('aborts its signal with LeaseLostError when the engine stops its container, and the name is free', async (t) => {
    // Arrange
    await using scene = await engine(t.signal);
    const lease = await scene.leases.acquire(scene.name);
    const lostBefore = lease.signal.aborted;
    assert.equal(lostBefore, false);

    // Act
    await (await scene.docker.containers.find(lease.id))?.stop();
    if (!lease.signal.aborted)
      await once(lease.signal, 'abort', { signal: t.signal });

    // Assert
    assert.ok(lease.signal.reason instanceof LeaseLostError);
    assert.equal(lease.signal.reason.subject, scene.name);
    await using next = await scene.leases.acquire(scene.name, {
      signal: t.signal,
    });
    assert.notEqual(next.id, lease.id);
  });

  test('is gone after its disposal with no loss, and a second disposal spares the next owner', async (t) => {
    // Arrange
    await using scene = await engine(t.signal);
    const lease = await scene.leases.acquire(scene.name);

    // Act
    await lease[Symbol.asyncDispose]();
    const left = await scene.containers();
    await using next = await scene.leases.acquire(scene.name);
    await lease[Symbol.asyncDispose]();

    // Assert
    assert.deepEqual(left, []);
    assert.equal(lease.signal.aborted, false);
    assert.equal(next.signal.aborted, false);
    assert.equal((await scene.docker.containers.find(scene.name))?.id, next.id);
  });

  test('collects the ended processes of a container in its process namespace', async (t) => {
    // Arrange
    await using scene = await engine(t.signal);
    await using lease = await scene.leases.hold();
    // The type of @zukhruf/docker does not have PidMode, so this is no literal in the call.
    const hostConfig = {
      AutoRemove: false,
      PidMode: `container:${lease.id}`,
    };
    const joined = await scene.docker.containers.create({
      Image: IMAGE,
      // Each `sleep` loses its parent at once, and ends long before the last line.
      Cmd: [
        'sh',
        '-c',
        'for i in $(seq 50); do (sleep 0.1 &); done; sleep 1; echo "orphans: $(pidof sleep | wc -w)"; grep -l "^State:.Z" /proc/[0-9]*/status | wc -l',
      ],
      Labels: scene.labels,
      HostConfig: hostConfig,
    });

    // Act
    await joined.start();
    await joined.wait({ signal: t.signal });

    // Assert
    assert.equal((await joined.logs()).stdout, 'orphans: 0\n0\n');
    assert.equal(lease.signal.aborted, false);
  });

  test(
    'that its owner abandons ends with no request and no loss, and its name is free',
    { skip },
    async (t) => {
      // Arrange
      await using scene = await engine(t.signal);
      await using scratch = await new TemporaryFiles().directory(
        'docker-lease-',
      );
      await using relay = await relayTo(
        scene.docker.host,
        scratch.path,
        RENAME,
      );
      await using other = await through(relay, scene);
      const lease = await other.leases.acquire(scene.name);
      const before = relay.requests.length;

      // Act
      lease.abandon();
      await left(scene, [], t.signal);
      await lease[Symbol.asyncDispose]();

      // Assert
      assert.deepEqual(relay.requests.slice(before), []);
      assert.equal(lease.signal.aborted, false);
      await using next = await scene.leases.tryAcquire(scene.name);
      assert.ok(next);
    },
  );

  test(
    'that its owner disposes on an engine that stopped answering ends all the same',
    { skip },
    async (t) => {
      // Arrange
      await using scene = await engine(t.signal);
      await using scratch = await new TemporaryFiles().directory(
        'docker-lease-',
      );
      await using relay = await relayTo(
        scene.docker.host,
        scratch.path,
        RENAME,
      );
      const other = await through(relay, scene);
      const lease = await other.leases.acquire(scene.name);
      relay.silence();

      // Act
      const disposed = assert.rejects(
        lease[Symbol.asyncDispose](),
        ClientDisposedError,
      );
      await left(scene, [], t.signal);
      await other[Symbol.asyncDispose]();

      // Assert
      await disposed;
      assert.equal(lease.signal.aborted, false);
    },
  );
});

describe('a call that waits', () => {
  test(
    'starts again when its container is removed before the start',
    { skip },
    async (t) => {
      // Arrange
      await using scene = await engine(t.signal);
      await using scratch = await new TemporaryFiles().directory(
        'docker-lease-',
      );
      await using relay = await relayTo(
        scene.docker.host,
        scratch.path,
        START,
        { hold: 'request' },
      );
      await using slow = await through(relay, scene);
      const holding = slow.leases.hold({ signal: t.signal });
      const first = startedContainer(await relay.seen);

      // Act
      await (await scene.docker.containers.find(first))?.remove();
      relay.pass();
      await using lease = await holding;

      // Assert
      assert.notEqual(lease.id, first);
      assert.deepEqual(
        (await scene.containers()).map(({ Id }) => Id),
        [lease.id],
      );
    },
  );

  test(
    'acquire() ends at the abort of its signal with the reason, and leaves no container',
    { skip },
    async (t) => {
      // Arrange
      await using scene = await engine(t.signal);
      await using scratch = await new TemporaryFiles().directory(
        'docker-lease-',
      );
      await using relay = await relayTo(scene.docker.host, scratch.path, WAITS);
      await using other = await through(relay, scene);
      await using lease = await scene.leases.acquire(scene.name);
      const controller = new AbortController();
      const reason = new Error('the caller stopped waiting');
      const waiting = other.leases.acquire(scene.name, {
        signal: controller.signal,
      });
      await relay.seen;

      // Act
      controller.abort(reason);

      // Assert
      await assert.rejects(waiting, reason);
      await left(scene, [lease.id], t.signal);
      assert.equal(lease.signal.aborted, false);
    },
  );

  void test.each(
    [
      ['create', CREATE, 'answer'],
      ['attach', ATTACH, 'request'],
    ] as const,
    ([step, request, hold]) =>
      test(
        `hold() whose ${step} the engine does not answer ends at the abort of its signal, and leaves no container`,
        { skip },
        async (t) => {
          // Arrange
          await using scene = await engine(t.signal);
          await using scratch = await new TemporaryFiles().directory(
            'docker-lease-',
          );
          await using relay = await relayTo(
            scene.docker.host,
            scratch.path,
            request,
            { hold },
          );
          await using slow = await through(relay, scene);
          const controller = new AbortController();
          const reason = new Error('the caller stopped waiting');
          const cut = slow.leases.hold({ signal: controller.signal });
          await relay.seen;

          // Act
          controller.abort(reason);

          // Assert
          await assert.rejects(cut, reason);
          relay.pass();
          await left(scene, [], t.signal);
        },
      ),
  );

  test(
    'hold() that is cancelled on an engine that stopped answering at the start rejects with the reason, and its process exits by itself',
    { skip },
    async (t) => {
      // Arrange
      await using scene = await engine(t.signal);
      await using scratch = await new TemporaryFiles().directory(
        'docker-lease-',
      );
      await using relay = await relayTo(
        scene.docker.host,
        scratch.path,
        START,
        { hold: 'request' },
      );
      await using child = await owner(
        `const controller = new AbortController();
             process.once('SIGUSR2', () => controller.abort(new Error('the caller stopped waiting')));
             await leases.hold({ signal: controller.signal }).catch((error) => console.log(error.message));`,
        scene,
        t.signal,
        { DOCKER_HOST: relay.host },
      );
      const line = child.lines()[Symbol.asyncIterator]().next();
      await relay.seen;
      relay.silence();

      // Act
      child.signal('SIGUSR2');

      // Assert
      assert.equal((await line).value, 'the caller stopped waiting');
      assert.equal((await child.ended).exitCode, 0);
    },
  );

  test('acquire() gives a lease that a later abort of its signal does not end', async (t) => {
    // Arrange
    await using scene = await engine(t.signal);
    const controller = new AbortController();
    await using lease = await scene.leases.acquire(scene.name, {
      signal: controller.signal,
    });
    const container = await scene.docker.containers.find(lease.id);
    assert.ok(container);

    // Act
    controller.abort();
    const { exitCode } = await container.exec({ Cmd: ['sleep', '1'] });

    // Assert
    assert.equal(exitCode, 0);
    assert.equal(lease.signal.aborted, false);
  });
});

describe('an image', () => {
  test('with no head rejects, and leaves no container', async (t) => {
    // Arrange
    await using scene = await engine(t.signal);
    const image = `zukhruf-lease-test:${scene.run}`;
    await scene.docker.images.build(
      {
        files: [
          {
            path: 'Dockerfile',
            data: `FROM ${IMAGE}\nRUN rm /bin/head\n`,
          },
        ],
      },
      { t: image, labels: scene.labels, signal: t.signal },
    );
    try {
      const leases = new DockerLeases({
        docker: scene.docker,
        image,
        labels: scene.labels,
      });

      // Act
      const holding = leases.hold({ signal: t.signal });

      // Assert
      await assert.rejects(
        holding,
        new RegExp(
          `${image}" has no \`cat\`, \`head\`, \`timeout\` or \`mkfifo\``,
        ),
      );
      await left(scene, [], t.signal);
    } finally {
      await scene.docker.images.remove(image, { force: true });
    }
  });
});

describe('a restart of an engine with live-restore', () => {
  test(
    'frees the names of an owner that was killed while the engine was down',
    { skip: skipRestart },
    async (t) => {
      // Arrange
      await using outer = await engine(t.signal);
      await using scratch = await new TemporaryFiles().directory(
        'docker-lease-',
      );
      const daemon = await restartableEngine(outer, scratch.path, t.signal);
      await using scene = await engine(t.signal, daemon.host);
      const names = ['acquired', 'tried', 'released'].map(
        (use) => `${scene.name}-${use}`,
      );
      const [acquired = '', tried = '', released = ''] = names;
      await using child = await owner(
        `for (const each of ${JSON.stringify(names)}) await leases.acquire(each);
         console.log('held'); setInterval(() => {}, 1_000);`,
        scene,
        t.signal,
        { DOCKER_HOST: daemon.host },
      );
      await child.lines()[Symbol.asyncIterator]().next();
      await daemon.kill();
      child.signal('SIGKILL');
      await child.ended;
      await daemon.boot();
      const { signal } = t;

      // Act
      const held = await scene.leases.isHeld(acquired, { signal });
      await using first = await scene.leases.acquire(acquired, { signal });
      await using second = await scene.leases.tryAcquire(tried, { signal });
      await scene.leases.released(released, { signal });

      // Assert
      assert.equal(held, false);
      assert.ok(second);
      assert.deepEqual(
        (await scene.containers()).map(({ Id }) => Id).toSorted(),
        [first.id, second.id].toSorted(),
      );
      assert.equal(first.signal.aborted, false);
      assert.equal(second.signal.aborted, false);
    },
  );

  test(
    'tells a living owner of its loss, and the next call on its client removes what it and a waiter left',
    { skip: skipRestart },
    async (t) => {
      // Arrange
      await using outer = await engine(t.signal);
      await using scratch = await new TemporaryFiles().directory(
        'docker-lease-',
      );
      const daemon = await restartableEngine(outer, scratch.path, t.signal);
      await using scene = await engine(t.signal, daemon.host);
      const lease = await scene.leases.acquire(scene.name);
      const unnamed = await scene.leases.hold();
      // The engine ends before or inside an answer to the waiter, and only the
      // first is a ConnectionFailedError (ADR 0011 of @zukhruf/docker).
      const waiting = assert.rejects(
        scene.leases.acquire(scene.name, { signal: t.signal }),
        (error) =>
          error instanceof ConnectionFailedError ||
          Reflect.get(Object(error), 'code') === 'ECONNRESET',
      );
      await running(scene, 3, t.signal);

      // Act
      await daemon.kill();
      for (const { signal } of [lease, unnamed])
        if (!signal.aborted) await once(signal, 'abort', { signal: t.signal });
      await waiting;
      await daemon.boot();
      // A caller can make a DockerLeases for each lease, as the store of @zukhruf/mutex does.
      await using next = await new DockerLeases({
        docker: scene.docker,
        image: IMAGE,
        labels: scene.labels,
      }).hold();

      // Assert
      assert.ok(lease.signal.reason instanceof LeaseLostError);
      assert.ok(unnamed.signal.reason instanceof LeaseLostError);
      await left(scene, [next.id], t.signal);
      assert.equal(next.signal.aborted, false);
    },
  );

  test(
    'tells acquire() that saw the owner alive before it, and the owner died with the engine',
    { skip: skipRestart },
    async (t) => {
      // Arrange: the look at the owner gets its answer from the engine before the restart.
      await using outer = await engine(t.signal);
      await using scratch = await new TemporaryFiles().directory(
        'docker-lease-',
      );
      const daemon = await restartableEngine(outer, scratch.path, t.signal);
      await using scene = await engine(t.signal, daemon.host);
      await using child = await owner(
        `const lease = await leases.acquire(name);
           console.log(lease.id); setInterval(() => {}, 1_000);`,
        scene,
        t.signal,
        { DOCKER_HOST: daemon.host },
      );
      const lines = child.lines()[Symbol.asyncIterator]();
      const id = await nextLine(lines);
      await using relay = await relayTo(
        daemon.host,
        join(scratch.path, 'relay'),
        new RegExp(`^GET \\S*/containers/${id}/json`),
        { hold: 'answer' },
      );
      await using other = await through(relay, scene);

      // Act
      const waiting = other.leases.acquire(scene.name, { signal: t.signal });
      await relay.seen;
      await daemon.kill();
      child.signal('SIGKILL');
      await child.ended;
      await daemon.boot();
      relay.pass();
      await using next = await waiting;

      // Assert
      assert.equal(next.signal.aborted, false);
    },
  );

  test(
    'never gives one name to two of five processes at once',
    { skip: skipRestart },
    async (t) => {
      // Arrange: an owner writes its pid into a file outside the engine, and
      // finds the file of a living process there only when both have the name.
      await using outer = await engine(t.signal);
      await using scratch = await new TemporaryFiles().directory(
        'docker-lease-',
      );
      const daemon = await restartableEngine(outer, scratch.path, t.signal);
      await using scene = await engine(t.signal, daemon.host);
      const marker = JSON.stringify(join(scratch.path, 'owner'));
      const contender = () =>
        owner(
          `import { readFileSync, unlinkSync, writeFileSync } from 'node:fs';
           import { setTimeout as delay } from 'node:timers/promises';
           const lives = (pid) => { try { return process.kill(pid, 0); } catch { return false; } };
           for (;;) {
             let lease;
             try { lease = await leases.acquire(name); } catch { await delay(50); continue; }
             if (!lease.signal.aborted) {
               try { writeFileSync(${marker}, String(process.pid), { flag: 'wx' }); }
               catch {
                 const other = Number(readFileSync(${marker}, 'utf8'));
                 if (lives(other)) console.log('overlap with ' + other);
                 writeFileSync(${marker}, String(process.pid));
               }
               console.log('turn');
               await delay(20, undefined, { signal: lease.signal }).catch(() => console.log('lost'));
               unlinkSync(${marker});
             }
             await lease[Symbol.asyncDispose]().catch(() => {});
           }`,
          scene,
          t.signal,
          { DOCKER_HOST: daemon.host },
        );
      await using contenders = new AsyncDisposableStack();
      const all = await Promise.all(Array.from({ length: 5 }, contender));
      const lines = new PassThrough({ objectMode: true });
      for (const child of all) {
        contenders.use(child);
        void (async () => {
          for await (const line of child.lines()) lines.write(line);
        })();
      }
      const seen: string[] = [];
      const turns = async (count: number) => {
        for (let turn = 0; turn < count;) {
          const line: unknown =
            lines.read() ??
            (await once(lines, 'readable', { signal: t.signal }), lines.read());
          if (typeof line !== 'string') continue;
          seen.push(line);
          if (line === 'turn') turn += 1;
        }
      };

      // Act: the second kill also kills a contender while the engine is down.
      for (const [index, victim] of [undefined, all[0], undefined].entries()) {
        await turns(10 + index);
        await daemon.kill();
        victim?.signal('SIGKILL');
        await victim?.ended;
        await daemon.boot();
      }
      await turns(10);

      // Assert: a kill of the daemon cuts one owner off at most, and nobody else ends a turn.
      assert.deepEqual(
        seen.filter((line) => line !== 'turn' && line !== 'lost'),
        [],
      );
      const lost = seen.filter((line) => line === 'lost').length;
      assert.ok(lost <= 3, `${lost} owners lost the name in 3 kills`);
    },
  );
});
