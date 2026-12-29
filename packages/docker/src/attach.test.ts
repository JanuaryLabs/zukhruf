import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { describe, test } from 'node:test';

import { TemporaryFiles } from '@zukhruf/fs';

import {
  ContainerNotFoundError,
  ContainerNotRunningError,
  Docker,
  type EventMessage,
} from './index.ts';
import {
  SSH_HOST,
  clientFlags,
  engineForSshd,
  engineVariables,
  ready,
  skipWithout,
  startEngineSshd,
} from './testing/engine-sshd.ts';
import { IMAGE, TEST_LABEL, connect, containerBody } from './testing/engine.ts';
import {
  localEngineSocket,
  skipWithoutLocalEngine,
} from './testing/local-engine.ts';
import {
  ENTRY,
  inheritedEnvironment,
  lastJson,
  runScenario,
} from './testing/scenario.ts';

const engineSocket = await localEngineSocket(process.env);
const needsLocalEngine = skipWithoutLocalEngine(engineSocket);
const sshEngine = await engineForSshd();

/** The IDs of the containers with the label of this test run. */
async function labeledIds(docker: Docker, run: string): Promise<string[]> {
  const listed = await docker.containers.list({
    all: true,
    filters: { label: [`${TEST_LABEL}=${run}`] },
  });
  return listed.map((summary) => summary.Id);
}

describe('container.attach()', () => {
  test('stdin of an attach reaches the main process, and close() ends its input', async (t) => {
    // Arrange
    await using docker = await connect(IMAGE, t.signal);
    await using container = await docker.containers.create(
      await containerBody(t.signal, {
        Cmd: ['cat'],
        OpenStdin: true,
        StdinOnce: true,
      }),
    );
    const attached = await container.attach({ stdin: true });
    await container.start();
    assert.ok(attached.stdin);
    const input = attached.stdin.getWriter();

    // Act
    await input.write(new TextEncoder().encode('in\n'));
    await input.close();
    const result = await attached.collect();

    // Assert
    assert.deepEqual(result, {
      exitCode: 0,
      stdout: 'in\n',
      stderr: '',
      output: 'in\n',
    });
  });

  test('an attach to an exited container is a ContainerNotRunningError with the state exited, and to a paused one with the state paused', async (t) => {
    // Arrange
    await using docker = await connect(IMAGE, t.signal);
    // Without AutoRemove, which removes the container when it exits.
    await using exited = await docker.containers.create(
      await containerBody(t.signal, {
        Cmd: ['true'],
        HostConfig: { AutoRemove: false },
      }),
    );
    await exited.start();
    await exited.wait({ condition: 'not-running' });
    await using paused = await docker.containers.create(
      await containerBody(t.signal),
    );
    await paused.start();
    await paused.pause();

    // Act
    const [toExited, toPaused] = await Promise.allSettled([
      exited.attach({ signal: t.signal }),
      paused.attach({ signal: t.signal }),
    ]);

    // Assert
    assert.equal(toExited.status, 'rejected');
    const fromExited: unknown = toExited.reason;
    assert.ok(fromExited instanceof ContainerNotRunningError);
    assert.equal(fromExited.container, exited.id);
    assert.equal(fromExited.state, 'exited');
    assert.equal(toPaused.status, 'rejected');
    const fromPaused: unknown = toPaused.reason;
    assert.ok(fromPaused instanceof ContainerNotRunningError);
    assert.equal(fromPaused.state, 'paused');
  });
});

/**
 * A scenario that connects with `connect`, creates a labeled `cat` that the
 * engine removes when it stops, attaches to its standard input with
 * `ref: false`, starts it, prints its ID, and then has nothing left to do.
 */
const holdAttach = (connect: string) => `
import { Docker } from ${JSON.stringify(ENTRY)};
const docker = await Docker.connect({ ...${connect}, environment: process.env, clock: globalThis });
const container = await docker.containers.create({
  Image: ${JSON.stringify(IMAGE)},
  Entrypoint: ['cat'],
  Cmd: [],
  OpenStdin: true,
  StdinOnce: true,
  AttachStdin: true,
  Labels: { ${JSON.stringify(TEST_LABEL)}: '' },
  HostConfig: { AutoRemove: true, NetworkMode: 'none' },
});
await container.attach({ stdin: true, ref: false });
await container.start();
console.log(JSON.stringify({ id: container.id }));
`;

/**
 * A scenario that connects with `connect`, starts a labeled container that the
 * engine removes when it stops, whose main process waits until an exec marked
 * itself and then until no `cat` is left, spawns that exec's `cat` on its
 * standard input with `ref: false`, prints the container's ID and the `cat`s
 * that run 1 s later, and then has nothing left to do.
 */
const holdSpawn = (connect: string) => `
import { Docker } from ${JSON.stringify(ENTRY)};
const docker = await Docker.connect({ ...${connect}, environment: process.env, clock: globalThis });
const container = await docker.containers.create({
  Image: ${JSON.stringify(IMAGE)},
  Entrypoint: ['sh', '-c', 'mkfifo /tmp/held 2>/dev/null; while read -r _; do :; done < /tmp/held'],
  Cmd: [],
  Labels: { ${JSON.stringify(TEST_LABEL)}: '' },
  HostConfig: { AutoRemove: true, NetworkMode: 'none' },
});
await container.start();
await container.spawn({ Cmd: ['sh', '-c', 'mkfifo /tmp/held 2>/dev/null; exec cat > /tmp/held'] }, { stdin: true, ref: false });
await new Promise((resolve) => setTimeout(resolve, 1000));
const { stdout } = await container.exec({ Cmd: ['pgrep', '-x', 'cat'] });
console.log(JSON.stringify({ id: container.id, held: stdout.trim() !== '' }));
`;

/** Resolves when the container is gone, and rejects with the reason of `signal` when it is still there. */
async function removed(
  docker: Docker,
  id: string,
  signal: AbortSignal,
): Promise<void> {
  try {
    await (
      await docker.containers.find(id)
    )?.wait({ condition: 'removed', signal });
  } catch (error) {
    if (!(error instanceof ContainerNotFoundError)) throw error;
  }
}

describe('container.attach({ ref: false })', () => {
  test(
    'through a Unix socket, a process that holds an attach with ref: false exits by itself, and its cat then ends and the engine removes it',
    { skip: needsLocalEngine },
    async (t) => {
      // Arrange
      await using home = await new TemporaryFiles().directory('docker-test-');
      const host = `unix://${String(engineSocket)}`;
      await using cleaner = await Docker.connect({ clock: globalThis, host });
      if (!(await cleaner.images.inspect(IMAGE)))
        await cleaner.images.pull(IMAGE);

      // Act
      const result = await runScenario(
        holdAttach(JSON.stringify({ host })),
        { HOME: home.path },
        t.signal,
      );

      // Assert
      assert.equal(result.exitCode, 0, result.stderr);
      const id: unknown = Reflect.get(Object(lastJson(result)), 'id');
      await removed(cleaner, String(id), t.signal);
      assert.equal(await cleaner.containers.find(String(id)), undefined);
    },
  );

  test(
    'through ssh, a process that holds an attach with ref: false exits by itself, its SSH connection ends, and the engine removes the cat',
    { skip: skipWithout(sshEngine) },
    async (t) => {
      // Arrange
      await using sshd = await startEngineSshd(
        engineVariables(ready(sshEngine)),
      );
      const sshFlags = await clientFlags(sshd);
      await using cleaner = await Docker.connect({
        clock: globalThis,
        host: `unix://${ready(sshEngine).engineSocket}`,
      });
      if (!(await cleaner.images.inspect(IMAGE)))
        await cleaner.images.pull(IMAGE);

      // Act
      const result = await runScenario(
        holdAttach(JSON.stringify({ host: SSH_HOST, sshFlags })),
        inheritedEnvironment(),
        t.signal,
      );

      // Assert
      assert.equal(result.exitCode, 0, result.stderr);
      const id: unknown = Reflect.get(Object(lastJson(result)), 'id');
      await removed(cleaner, String(id), t.signal);
      assert.equal(await cleaner.containers.find(String(id)), undefined);
      await sshd.connectionsEnded({ signal: t.signal });
    },
  );
});

describe('container.spawn({ ref: false })', () => {
  test(
    'through a Unix socket, a process that holds an exec with ref: false exits by itself, and its cat then ends',
    { skip: needsLocalEngine },
    async (t) => {
      // Arrange
      await using home = await new TemporaryFiles().directory('docker-test-');
      const host = `unix://${String(engineSocket)}`;
      await using cleaner = await Docker.connect({ clock: globalThis, host });
      if (!(await cleaner.images.inspect(IMAGE)))
        await cleaner.images.pull(IMAGE);

      // Act
      const result = await runScenario(
        holdSpawn(JSON.stringify({ host })),
        { HOME: home.path },
        t.signal,
      );

      // Assert: the main process ends when no cat is left.
      assert.equal(result.exitCode, 0, result.stderr);
      const printed: unknown = lastJson(result);
      const id: unknown = Reflect.get(Object(printed), 'id');
      const held: unknown = Reflect.get(Object(printed), 'held');
      assert.equal(held, true, 'The cat runs while its holder lives');
      await removed(cleaner, String(id), t.signal);
      assert.equal(await cleaner.containers.find(String(id)), undefined);
    },
  );
});

describe('containers.run()', () => {
  test('run() gives the output and a non-zero exit code, keeps the labels and removes its container', async (t) => {
    // Arrange
    await using docker = await connect(IMAGE, t.signal);
    const run = randomUUID();
    const events = await docker.watch({
      filters: { type: ['container'], label: [`${TEST_LABEL}=${run}`] },
      signal: t.signal,
    });
    try {
      // Act
      const result = await docker.containers.run(
        await containerBody(t.signal, {
          Cmd: ['sh', '-c', 'echo out; echo err >&2; exit 2'],
          Labels: { [TEST_LABEL]: run },
        }),
      );

      // Assert
      assert.equal(result.exitCode, 2);
      assert.equal(result.stdout, 'out\n');
      assert.equal(result.stderr, 'err\n');
      const actions: string[] = [];
      await events.find((event: EventMessage) => {
        actions.push(event.Action ?? '');
        return event.Action === 'destroy';
      });
      assert.ok(actions.includes('create'), actions.join());
      assert.ok(actions.includes('start'), actions.join());
      assert.equal(actions.at(-1), 'destroy');
      assert.deepEqual(await labeledIds(docker, run), []);
    } finally {
      events.destroy();
    }
  });

  test('a cancel while the container runs rejects with the reason and removes the container', async (t) => {
    // Arrange
    await using docker = await connect(IMAGE, t.signal);
    const run = randomUUID();
    const controller = new AbortController();
    const reason = new Error('the caller stopped waiting');
    const events = await docker.watch({
      filters: { label: [`${TEST_LABEL}=${run}`], event: ['start'] },
      signal: t.signal,
    });
    try {
      const running = docker.containers.run(
        await containerBody(t.signal, { Labels: { [TEST_LABEL]: run } }),
        { signal: controller.signal },
      );
      running.catch(() => undefined);
      await events.find(() => true);

      // Act
      controller.abort(reason);

      // Assert
      await assert.rejects(running, (error: unknown) => error === reason);
      assert.deepEqual(await labeledIds(docker, run), []);
    } finally {
      events.destroy();
    }
  });
});
