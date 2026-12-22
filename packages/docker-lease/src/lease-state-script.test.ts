import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

import { Docker } from '@zukhruf/docker';
import { test } from '@zukhruf/parameterized-test';
import { Command } from '@zukhruf/process';

import { DockerLeases, LEASE_STATE_SCRIPT } from './index.ts';

const IMAGE = 'busybox:1.37.0';
const LEASE_LABEL = 'dev.zukhruf.docker-lease';

/** Runs `lease_state` for `id` in the `sh` of this machine, with its Docker CLI. */
const leaseState = (id: string, environment: NodeJS.ProcessEnv = process.env) =>
  new Command(
    'sh',
    ['-c', `${LEASE_STATE_SCRIPT}\nlease_state "$1"`, 'sh', id],
    {
      env: environment,
      clock: globalThis,
    },
  ).run();

/** A container of the shape of a lease, whose `holder` label says what holds it. */
function container(docker: Docker, run: string, holder: string) {
  return docker.containers.create({
    Image: IMAGE,
    Cmd: ['sleep', 'infinity'],
    Labels: { [`${LEASE_LABEL}.test`]: run, [LEASE_LABEL]: holder },
  });
}

void test.each(
  [
    {
      lease: 'whose owner lives',
      state: 'living',
      arrange: async (docker: Docker, run: string) => {
        const labels = { [`${LEASE_LABEL}.test`]: run };
        return new DockerLeases({ docker, image: IMAGE, labels }).hold();
      },
    },
    {
      lease: 'that its owner gave up',
      state: 'ended',
      arrange: async (docker: Docker, run: string) => {
        const labels = { [`${LEASE_LABEL}.test`]: run };
        await using lease = await new DockerLeases({
          docker,
          image: IMAGE,
          labels,
        }).hold();
        return { id: lease.id };
      },
    },
    {
      lease:
        'that runs with no exec, as a restart of the engine leaves the one of a dead owner',
      state: 'dead',
      arrange: async (docker: Docker, run: string) => {
        const created = await container(docker, run, 'exec');
        await created.start();
        return created;
      },
    },
    {
      lease: 'that something else than an exec holds',
      state: 'living',
      arrange: async (docker: Docker, run: string) => {
        const created = await container(docker, run, '');
        await created.start();
        return created;
      },
    },
    {
      lease: 'that was created and never started',
      state: 'ended',
      arrange: (docker: Docker, run: string) => container(docker, run, 'exec'),
    },
  ],
  ({ lease, state, arrange }) =>
    test(`lease_state writes "${state}" for a lease ${lease}`, async (t) => {
      // Arrange
      const run = randomUUID();
      await using docker = await Docker.connect({
        clock: globalThis,
        environment: process.env,
      });
      if ((await docker.images.inspect(IMAGE)) === undefined)
        await docker.images.pull(IMAGE, { signal: t.signal });
      try {
        const { id } = await arrange(docker, run);

        // Act
        const { exitCode, stdout } = await leaseState(id);

        // Assert
        assert.deepEqual(
          { exitCode, stdout },
          { exitCode: 0, stdout: `${state}\n` },
        );
      } finally {
        const filters = { label: [`${LEASE_LABEL}.test=${run}`] };
        for (const { Id } of await docker.containers.list({
          all: true,
          filters,
        }))
          await (
            await docker.containers.find(Id)
          )?.remove({ force: true, v: true });
      }
    }),
);

test('lease_state fails and writes no state when the engine does not answer, because that says nothing about the owner', async () => {
  // Act
  const { exitCode, stdout } = await leaseState('0'.repeat(64), {
    ...process.env,
    DOCKER_CONTEXT: undefined,
    DOCKER_HOST: 'unix:///nonexistent/engine.sock',
  });

  // Assert
  assert.notEqual(exitCode, 0);
  assert.equal(stdout, '');
});
