import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { TemporaryFiles } from '@zukhruf/fs';
import { Command } from '@zukhruf/process';

import {
  ContainerNotFoundError,
  ContainerNotRunningError,
  Docker,
  type EngineApi,
  NetworkNotFoundError,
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
import {
  IMAGE,
  TEST_LABEL,
  connect,
  heldRun,
  removeLabeled,
} from './testing/engine.ts';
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

/** The IDs of the containers with the label of this test run. */
async function labeledIds(docker: Docker, run: string): Promise<string[]> {
  const listed = await docker.containers.list({
    all: true,
    filters: { label: [`${TEST_LABEL}=${run}`] },
  });
  return listed.map((summary) => summary.Id);
}

describe('container.attach()', () => {
  test('an attach before start() gets all output and the exit code', async (t) => {
    // Arrange
    await using docker = await connect(IMAGE, t.signal);
    const run = await heldRun(t.signal);
    try {
      const container = await docker.containers.create({
        Image: IMAGE,
        Cmd: ['sh', '-c', 'echo one; sleep 0.2; echo two >&2; exit 5'],
        Labels: { [TEST_LABEL]: run },
      });

      // Act
      const attached = await container.attach();
      await container.start();
      const result = await attached.collect();

      // Assert
      assert.deepEqual(result, {
        exitCode: 5,
        stdout: 'one\n',
        stderr: 'two\n',
        output: 'one\ntwo\n',
      });
    } finally {
      await removeLabeled(docker, run);
    }
  });

  test('an attach to a running container gets the output from then on and the exit code when it stops', async (t) => {
    // Arrange
    await using docker = await connect(IMAGE, t.signal);
    const run = await heldRun(t.signal);
    try {
      const container = await docker.containers.create({
        Image: IMAGE,
        Cmd: [
          'sh',
          '-c',
          'mkfifo /tmp/late; echo early; read line < /tmp/late; echo late; exit 4',
        ],
        Labels: { [TEST_LABEL]: run },
      });
      await container.start();
      for await (const _early of container.followLogs({
        signal: t.signal,
      })) {
        break;
      }

      // Act: the engine subscribes an attach to the output before it answers
      // it (AttachStreams before GetStreams in moby's daemon/attach.go, v25 to
      // v29), so "late", which the write to the FIFO releases, comes after the
      // attach is in place.
      const attached = await container.attach();
      await container.exec({ Cmd: ['sh', '-c', 'echo > /tmp/late'] });
      const result = await attached.collect();

      // Assert
      assert.deepEqual(result, {
        exitCode: 4,
        stdout: 'late\n',
        stderr: '',
        output: 'late\n',
      });
    } finally {
      await removeLabeled(docker, run);
    }
  });

  test('stdin of an attach reaches the main process, and close() ends its input', async (t) => {
    // Arrange
    await using docker = await connect(IMAGE, t.signal);
    const run = await heldRun(t.signal);
    try {
      const container = await docker.containers.create({
        Image: IMAGE,
        Cmd: ['cat'],
        OpenStdin: true,
        StdinOnce: true,
        Labels: { [TEST_LABEL]: run },
      });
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
    } finally {
      await removeLabeled(docker, run);
    }
  });

  test('an attach to an exited container is a ContainerNotRunningError with the state exited, and to a paused one with the state paused', async (t) => {
    // Arrange
    await using docker = await connect(IMAGE, t.signal);
    const run = await heldRun(t.signal);
    try {
      const exited = await docker.containers.create({
        Image: IMAGE,
        Cmd: ['true'],
        Labels: { [TEST_LABEL]: run },
      });
      await exited.start();
      await exited.wait({ condition: 'not-running' });
      const paused = await docker.containers.create({
        Image: IMAGE,
        Cmd: ['sleep', '300'],
        Labels: { [TEST_LABEL]: run },
      });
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
    } finally {
      await removeLabeled(docker, run);
    }
  });
});

const engineSocket = await localEngineSocket(process.env);
const needsLocalEngine = skipWithoutLocalEngine(engineSocket);
const sshEngine = await engineForSshd();

/**
 * A scenario that connects with `connect`, creates a labeled `cat` that the
 * engine removes when it stops, attaches to its standard input with the
 * options `attach`, starts it, prints its ID, and then has nothing left to do.
 */
const holdAttach = (connect: string, run: string, attach: string) => `
import { Docker } from ${JSON.stringify(ENTRY)};
const docker = await Docker.connect({ ...${connect}, environment: process.env, clock: globalThis });
const container = await docker.containers.create({
  Image: ${JSON.stringify(IMAGE)},
  Entrypoint: ['cat'],
  Cmd: [],
  OpenStdin: true,
  StdinOnce: true,
  AttachStdin: true,
  Labels: { ${JSON.stringify(TEST_LABEL)}: ${JSON.stringify(run)} },
  HostConfig: { AutoRemove: true },
});
await container.attach(${attach});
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
const holdSpawn = (connect: string, run: string) => `
import { Docker } from ${JSON.stringify(ENTRY)};
const docker = await Docker.connect({ ...${connect}, environment: process.env, clock: globalThis });
const container = await docker.containers.create({
  Image: ${JSON.stringify(IMAGE)},
  Entrypoint: ['sh', '-c', 'mkfifo /tmp/held 2>/dev/null; while read -r _; do :; done < /tmp/held'],
  Cmd: [],
  Labels: { ${JSON.stringify(TEST_LABEL)}: ${JSON.stringify(run)} },
  HostConfig: { AutoRemove: true },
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
      const run = await heldRun(t.signal);
      try {
        // Act
        const result = await runScenario(
          holdAttach(
            JSON.stringify({ host }),
            run,
            '{ stdin: true, ref: false }',
          ),
          { HOME: home.path },
          t.signal,
        );

        // Assert
        assert.equal(result.exitCode, 0, result.stderr);
        const id: unknown = Reflect.get(Object(lastJson(result)), 'id');
        await removed(cleaner, String(id), t.signal);
        assert.equal(await cleaner.containers.find(String(id)), undefined);
      } finally {
        await removeLabeled(cleaner, run);
      }
    },
  );

  test(
    'without ref: false, the attach keeps the process running',
    { skip: needsLocalEngine },
    async (t) => {
      // Arrange
      await using home = await new TemporaryFiles().directory('docker-test-');
      const host = `unix://${String(engineSocket)}`;
      await using cleaner = await Docker.connect({ clock: globalThis, host });
      if (!(await cleaner.images.inspect(IMAGE)))
        await cleaner.images.pull(IMAGE);
      const run = await heldRun(t.signal);
      const scenario = new Command(
        process.execPath,
        [
          '--input-type=module',
          '--eval',
          `process.on('SIGUSR2', () => console.log('runs'));
${holdAttach(JSON.stringify({ host }), run, '{ stdin: true }')}`,
        ],
        { name: 'scenario', env: { HOME: home.path }, clock: globalThis },
      );
      try {
        // Act: the scenario reaches its hold. An end before the hold line
        // rejects the start with the stderr tail. Then the same scenario with
        // ref: false starts, reaches its hold and exits by itself. A signal
        // handler keeps no process running, so only an attach that does lets
        // the first scenario answer after that.
        await using held = await scenario.start({
          stdin: 'ignore',
          ready: { line: /"id"/ },
          signal: t.signal,
        });
        const unheld = await runScenario(
          holdAttach(
            JSON.stringify({ host }),
            run,
            '{ stdin: true, ref: false }',
          ),
          { HOME: home.path },
          t.signal,
        );
        held.signal('SIGUSR2');
        const lines = held.lines()[Symbol.asyncIterator]();
        await lines.next();
        const answer = await lines.next();

        // Assert
        assert.equal(unheld.exitCode, 0, unheld.stderr);
        assert.equal(answer.value, 'runs', 'The attach must keep it running');
        held.signal('SIGKILL');
        assert.deepEqual(await held.ended, { signal: 'SIGKILL' });
      } finally {
        await removeLabeled(cleaner, run);
      }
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
      const run = await heldRun(t.signal);
      try {
        // Act
        const result = await runScenario(
          holdAttach(
            JSON.stringify({ host: SSH_HOST, sshFlags }),
            run,
            '{ stdin: true, ref: false }',
          ),
          inheritedEnvironment(),
          t.signal,
        );

        // Assert
        assert.equal(result.exitCode, 0, result.stderr);
        const id: unknown = Reflect.get(Object(lastJson(result)), 'id');
        await removed(cleaner, String(id), t.signal);
        assert.equal(await cleaner.containers.find(String(id)), undefined);
        await sshd.connectionsEnded({ signal: t.signal });
      } finally {
        await removeLabeled(cleaner, run);
      }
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
      const run = await heldRun(t.signal);
      try {
        // Act
        const result = await runScenario(
          holdSpawn(JSON.stringify({ host }), run),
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
      } finally {
        await removeLabeled(cleaner, run);
      }
    },
  );

  test(
    'through ssh, a process that holds an exec with ref: false exits by itself, its SSH connection ends, and its cat then ends',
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
      const run = await heldRun(t.signal);
      try {
        // Act
        const result = await runScenario(
          holdSpawn(JSON.stringify({ host: SSH_HOST, sshFlags }), run),
          inheritedEnvironment(),
          t.signal,
        );

        // Assert
        assert.equal(result.exitCode, 0, result.stderr);
        const printed: unknown = lastJson(result);
        const id: unknown = Reflect.get(Object(printed), 'id');
        const held: unknown = Reflect.get(Object(printed), 'held');
        assert.equal(held, true, 'The cat runs while its holder lives');
        await removed(cleaner, String(id), t.signal);
        assert.equal(await cleaner.containers.find(String(id)), undefined);
        await sshd.connectionsEnded({ signal: t.signal });
      } finally {
        await removeLabeled(cleaner, run);
      }
    },
  );
});

describe('containers.run()', () => {
  test('run() gives the output and a non-zero exit code, keeps the labels and removes its container', async (t) => {
    // Arrange
    await using docker = await connect(IMAGE, t.signal);
    const run = await heldRun(t.signal);
    const events = await docker.watch({
      filters: { type: ['container'], label: [`${TEST_LABEL}=${run}`] },
      signal: t.signal,
    });
    try {
      // Act
      const result = await docker.containers.run({
        Image: IMAGE,
        Cmd: ['sh', '-c', 'echo out; sleep 0.2; echo err >&2; exit 2'],
        Labels: { [TEST_LABEL]: run },
      });

      // Assert
      assert.deepEqual(result, {
        exitCode: 2,
        stdout: 'out\n',
        stderr: 'err\n',
        output: 'out\nerr\n',
      });
      const actions: string[] = [];
      await events.find((event: EngineApi.EventMessage) => {
        actions.push(event.Action ?? '');
        return event.Action === 'destroy';
      });
      assert.ok(actions.includes('create'), actions.join());
      assert.ok(actions.includes('start'), actions.join());
      assert.equal(actions.at(-1), 'destroy');
      assert.deepEqual(await labeledIds(docker, run), []);
    } finally {
      events.destroy();
      await removeLabeled(docker, run);
    }
  });

  test('with a TTY, run() gives standard error in stdout', async (t) => {
    // Arrange
    await using docker = await connect(IMAGE, t.signal);
    const run = await heldRun(t.signal);
    try {
      // Act
      const result = await docker.containers.run({
        Image: IMAGE,
        Cmd: ['sh', '-c', 'echo err >&2'],
        Tty: true,
        Labels: { [TEST_LABEL]: run },
      });

      // Assert
      assert.equal(result.exitCode, 0);
      assert.equal(result.stderr, '');
      assert.match(result.stdout, /err/);
    } finally {
      await removeLabeled(docker, run);
    }
  });

  test('a cancel while the container runs rejects with the reason and removes the container', async (t) => {
    // Arrange
    await using docker = await connect(IMAGE, t.signal);
    const run = await heldRun(t.signal);
    const controller = new AbortController();
    const reason = new Error('the caller stopped waiting');
    const events = await docker.watch({
      filters: { label: [`${TEST_LABEL}=${run}`], event: ['start'] },
      signal: t.signal,
    });
    try {
      const running = docker.containers.run(
        {
          Image: IMAGE,
          Cmd: ['sleep', '300'],
          Labels: { [TEST_LABEL]: run },
        },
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
      await removeLabeled(docker, run);
    }
  });

  test('a start that fails rejects with its error and removes the container', async (t) => {
    // Arrange
    await using docker = await connect(IMAGE, t.signal);
    const run = await heldRun(t.signal);
    const network = `zukhruf-missing-${run}`;
    try {
      // Act
      const running = docker.containers.run({
        Image: IMAGE,
        Cmd: ['true'],
        Labels: { [TEST_LABEL]: run },
        HostConfig: { NetworkMode: network },
      });

      // Assert
      await assert.rejects(running, NetworkNotFoundError);
      assert.deepEqual(await labeledIds(docker, run), []);
    } finally {
      await removeLabeled(docker, run);
    }
  });
});
