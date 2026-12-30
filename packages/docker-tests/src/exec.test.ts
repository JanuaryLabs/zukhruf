import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { setImmediate } from 'node:timers/promises';

import {
  ContainerNotFoundError,
  ContainerNotRunningError,
} from '@zukhruf/docker';

import { connect, containerBody } from './testing/engine.ts';

describe('container.exec()', () => {
  test('stdin reaches the command, and the end of the input ends it: cat gives the input back', async (t) => {
    // Arrange
    await using docker = await connect(t.signal);
    await using container = await docker.containers.create(
      await containerBody(t.signal),
    );
    await container.start();

    // Act
    const result = await container.exec(
      { Cmd: ['cat'] },
      { stdin: 'hello\n', signal: t.signal },
    );

    // Assert
    assert.deepEqual(result, {
      exitCode: 0,
      stdout: 'hello\n',
      stderr: '',
      output: 'hello\n',
    });
  });

  test('a character whose bytes come in two writes, with stderr between them, is one character in stdout and output', async (t) => {
    // Arrange
    await using docker = await connect(t.signal);
    await using container = await docker.containers.create(
      await containerBody(t.signal),
    );
    await container.start();

    // Act: the two bytes of 'é', with a pause between them.
    const result = await container.exec({
      Cmd: [
        'sh',
        '-c',
        "printf '\\303'; sleep 0.3; echo x >&2; sleep 0.3; printf '\\251'",
      ],
    });

    // Assert
    assert.equal(result.stdout, 'é');
    assert.equal(result.stderr, 'x\n');
    assert.equal(result.output, 'x\né');
  });

  test('exec() of a stopped container is a ContainerNotRunningError with the state exited, and of a paused one with the state paused', async (t) => {
    // Arrange
    await using docker = await connect(t.signal);
    // Without AutoRemove, which removes the container when it stops.
    await using stopped = await docker.containers.create(
      await containerBody(t.signal, { HostConfig: { AutoRemove: false } }),
    );
    await stopped.start();
    await stopped.stop({ t: 0 });
    await using paused = await docker.containers.create(
      await containerBody(t.signal),
    );
    await paused.start();
    await paused.pause();

    // Act
    const [onStopped, onPaused] = await Promise.allSettled([
      stopped.exec({ Cmd: ['true'] }),
      paused.exec({ Cmd: ['true'] }),
    ]);

    // Assert
    assert.equal(onStopped.status, 'rejected');
    const fromStopped: unknown = onStopped.reason;
    assert.ok(fromStopped instanceof ContainerNotRunningError);
    assert.equal(fromStopped.container, stopped.id);
    assert.equal(fromStopped.state, 'exited');
    assert.equal(fromStopped.status, 409);
    assert.equal(onPaused.status, 'rejected');
    const fromPaused: unknown = onPaused.reason;
    assert.ok(fromPaused instanceof ContainerNotRunningError);
    assert.equal(fromPaused.container, paused.id);
    assert.equal(fromPaused.state, 'paused');
  });

  test('exec() of a removed container is a ContainerNotFoundError with its ID', async (t) => {
    // Arrange
    await using docker = await connect(t.signal);
    await using container = await docker.containers.create(
      await containerBody(t.signal),
    );
    await container.start();
    await container.remove({ force: true });

    // Act
    const executing = container.exec({ Cmd: ['true'] });

    // Assert
    await assert.rejects(executing, (error: unknown) => {
      assert.ok(error instanceof ContainerNotFoundError);
      assert.equal(error.container, container.id);
      return true;
    });
  });
});

describe('container.spawn()', () => {
  test('an empty write does not end the input, and close() ends it', async (t) => {
    // Arrange
    await using docker = await connect(t.signal);
    await using container = await docker.containers.create(
      await containerBody(t.signal),
    );
    await container.start();
    const cat = await container.spawn({ Cmd: ['cat'] }, { stdin: true });
    assert.ok(cat.stdin);
    const input = cat.stdin.getWriter();
    let ended = false;
    const collecting = cat.collect().finally(() => {
      ended = true;
    });

    // Act: a second cat starts after the empty write, and it ends because its input ends.
    await input.write(new Uint8Array(0));
    const other = await container.spawn({ Cmd: ['cat'] }, { stdin: true });
    await other.stdin?.close();
    await other.collect();
    assert.equal(ended, false, 'The empty write must not end the input');
    await input.write(new TextEncoder().encode('hi\n'));
    await input.close();
    const result = await collecting;

    // Assert
    assert.deepEqual(result, {
      exitCode: 0,
      stdout: 'hi\n',
      stderr: '',
      output: 'hi\n',
    });
  });

  test('a second iteration of a container process rejects', async (t) => {
    // Arrange
    await using docker = await connect(t.signal);
    await using container = await docker.containers.create(
      await containerBody(t.signal),
    );
    await container.start();
    const echo = await container.spawn({ Cmd: ['echo', 'once'] });
    let first = '';
    for await (const { data } of echo) first += new TextDecoder().decode(data);

    // Act
    const again = Array.fromAsync(echo);

    // Assert
    assert.equal(first, 'once\n');
    await assert.rejects(again, /once/);
  });

  test('an iteration that ends early and an exit code that no one reads cause no unhandled rejection', async (t) => {
    // Arrange
    await using docker = await connect(t.signal);
    const unhandled: unknown[] = [];
    const record = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', record);
    try {
      await using container = await docker.containers.create(
        await containerBody(t.signal),
      );
      await container.start();
      await using caller = await connect(t.signal);
      const shell = await (
        await caller.containers.find(container.id)
      )?.spawn({ Cmd: ['sh', '-c', 'echo first; sleep 300'] });
      assert.ok(shell);

      // Act: the disposal resolves when each connection of the caller closed, and Node reports an unhandled rejection before the next turn.
      for await (const _chunk of shell) break;
      await caller[Symbol.asyncDispose]();
      await setImmediate();

      // Assert
      assert.deepEqual(unhandled, []);
      await assert.rejects(
        shell.exitCode,
        /The iteration ended before the output ended/,
      );
    } finally {
      process.off('unhandledRejection', record);
    }
  });

  test('an abort of the signal rejects the iteration with its reason', async (t) => {
    // Arrange
    await using docker = await connect(t.signal);
    await using container = await docker.containers.create(
      await containerBody(t.signal),
    );
    await container.start();
    const controller = new AbortController();
    const reason = new Error('the caller stopped reading');
    const shell = await container.spawn(
      { Cmd: ['sh', '-c', 'echo first; sleep 300'] },
      { signal: controller.signal },
    );
    const chunks = shell[Symbol.asyncIterator]();
    await chunks.next();

    // Act
    controller.abort(reason);
    const next = chunks.next();

    // Assert
    await assert.rejects(next, (error: unknown) => error === reason);
  });
});
