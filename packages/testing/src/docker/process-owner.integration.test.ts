import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { aborted } from 'node:util';

import { untilAborted } from '@zukhruf/async';
import { Docker, NameConflictError } from '@zukhruf/docker';
import { LeaseLostError } from '@zukhruf/docker-reaper';
import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';
import { Command } from '@zukhruf/process';

import { waitFor } from '../async/index.ts';
import { library } from '../testing/child-process.ts';
import { engine, proxyless } from '../testing/current-engine.ts';
import { EngineProxy } from '../testing/engine-proxy.ts';
import { DockerTestbed, type SharedDocker, forLogMessage } from './index.ts';
import { processOwner } from './testbed.ts';

const image = 'alpine:latest';
const label = 'dev.zukhruf.testing.verification';
const OWNER_LABEL = 'dev.zukhruf.docker-reaper.owner.v1';

const labelled = (client: SharedDocker, scope: string) =>
  client.containers.list({
    all: true,
    filters: { label: [`${label}=${scope}`] },
  });

/**
 * A testbed that reaches the engine through `proxy`, so its owner is not the
 * one of the other tests of this process, which run at the same time.
 */
const testbedOn = (proxy: EngineProxy) =>
  new DockerTestbed({
    environment: {
      ...process.env,
      DOCKER_CONTEXT: undefined,
      DOCKER_HOST: proxy.host,
    },
  });

/** Ends the lease of the owner that `testbed` uses, as a cut connection does. */
async function loseOwner(
  testbed: DockerTestbed,
  signal: AbortSignal,
): Promise<void> {
  const owner = await processOwner(testbed);
  const { [OWNER_LABEL]: lease = '' } = await owner.labels();
  const client = await testbed.client();
  const lost = aborted(owner.signal, owner);
  await (await client.containers.find(lease))?.remove({ force: true });
  await untilAborted(lost, signal);
}

/** Whether `error` tells that the owner was lost. */
const tellsTheLoss = (error: unknown): boolean =>
  Error.isError(error) && error.cause instanceof LeaseLostError;

test(
  'a container whose owner was lost rejects each call with the loss as its cause, and the next container of the testbed runs',
  { skip: proxyless },
  async (t) => {
    // Arrange
    await using proxy = await EngineProxy.start(engine);
    const testbed = testbedOn(proxy);
    const client = await testbed.client();
    const body = { Image: image, Cmd: ['sleep', '600'] };
    await using container = await testbed.start(body);
    await using server = await testbed.serve(body, { internalPort: 8080 });

    // Act
    await loseOwner(testbed, t.signal);
    await waitFor(
      async () => {
        for (const { id } of [container, server.container])
          assert.equal(await client.containers.find(id), undefined);
      },
      { signal: t.signal, interval: 200 },
    );

    // Assert
    await assert.rejects(container.exec({ Cmd: ['true'] }), tellsTheLoss);
    await assert.rejects(server.container.inspect(), tellsTheLoss);
    await assert.rejects(Array.fromAsync(container.followLogs()), tellsTheLoss);
    await using next = await testbed.start(body);
    assert.equal((await next.exec({ Cmd: ['true'] })).exitCode, 0);
  },
);

void test.each(
  [
    {
      call: 'start() with a wait',
      act: (testbed: DockerTestbed, Labels: Record<string, string>) =>
        testbed.start(
          { Image: image, Cmd: ['sleep', '600'], Labels },
          { wait: { until: forLogMessage('never'), timeout: 120_000 } },
        ),
    },
    {
      call: 'serve() with a start attempt left',
      act: (testbed: DockerTestbed, Labels: Record<string, string>) =>
        testbed.serve(
          { Image: image, Cmd: ['sleep', '600'], Labels },
          {
            internalPort: 8080,
            startupAttempts: 2,
            wait: { until: forLogMessage('never'), timeout: 120_000 },
          },
        ),
    },
    {
      call: 'run()',
      act: (testbed: DockerTestbed, Labels: Record<string, string>) =>
        testbed.run({ Image: image, Cmd: ['sleep', '600'], Labels }),
    },
  ],
  ({ call, act }) =>
    test(
      `a ${call} whose owner is lost while it waits rejects with the loss as its cause, and leaves no container`,
      { skip: proxyless },
      async (t) => {
        // Arrange
        await using proxy = await EngineProxy.start(engine);
        const testbed = testbedOn(proxy);
        const client = await testbed.client();
        const scope = randomUUID();
        const outcome = act(testbed, { [label]: scope }).then(
          () => 'resolved',
          (error: unknown) => error,
        );
        await waitFor(
          async () =>
            assert.equal((await labelled(client, scope))[0]?.State, 'running'),
          { signal: t.signal, interval: 200 },
        );

        // Act
        await loseOwner(testbed, t.signal);

        // Assert
        const failure = await untilAborted(outcome, t.signal);
        assert.ok(tellsTheLoss(failure), String(failure));
        assert.deepEqual(await labelled(client, scope), []);
      },
    ),
);

test('a killed process leaves no container of start(), serve() or run()', async (t) => {
  // Arrange
  const client = await new DockerTestbed({
    environment: process.env,
  }).client();
  const scope = randomUUID();
  const body = JSON.stringify({
    Image: image,
    Cmd: ['sleep', '600'],
    Labels: { [label]: scope },
  });
  await using child = await new Command(
    process.execPath,
    [
      '--input-type=module',
      '--eval',
      `
        import { DockerTestbed } from ${library};
        const testbed = new DockerTestbed({ environment: process.env });
        await Promise.all([
          testbed.start(${body}),
          testbed.serve(${body}, { internalPort: 8080 }),
          testbed.run(${body}),
        ]);
      `,
    ],
    { name: 'test process', env: process.env, clock: globalThis },
  ).start({ stdin: 'ignore', stderr: 'inherit' });
  await waitFor(
    async () =>
      assert.deepEqual(
        (await labelled(client, scope)).map(({ State }) => State),
        ['running', 'running', 'running'],
      ),
    { signal: t.signal, interval: 200 },
  );

  // Act
  child.signal('SIGKILL');
  await child.ended;

  // Assert
  await waitFor(
    async () => assert.deepEqual(await labelled(client, scope), []),
    { signal: t.signal, interval: 200 },
  );
});

void test.each(
  [
    {
      call: 'start()',
      act: (
        testbed: DockerTestbed,
        Labels: Record<string, string>,
        name: string,
      ) =>
        testbed.start(
          { Image: image, Cmd: ['sleep', '600'], Labels },
          { name },
        ),
    },
    {
      call: 'serve()',
      act: (
        testbed: DockerTestbed,
        Labels: Record<string, string>,
        name: string,
      ) =>
        testbed.serve(
          { Image: image, Cmd: ['sleep', '600'], Labels },
          { name, internalPort: 8080 },
        ),
    },
    {
      call: 'run()',
      act: (
        testbed: DockerTestbed,
        Labels: Record<string, string>,
        name: string,
      ) => testbed.run({ Image: image, Cmd: ['true'], Labels }, { name }),
    },
  ],
  ({ call, act }) =>
    test(`a ${call} with a name that another container has rejects with NameConflictError and leaves no container`, async () => {
      // Arrange
      const testbed = new DockerTestbed({ environment: process.env });
      const client = await testbed.client();
      const scope = randomUUID();
      const name = `zukhruf-testing-taken-${scope}`;
      await using _holder = await testbed.start(
        { Image: image, Cmd: ['sleep', '600'] },
        { name },
      );

      // Act
      const failure = await act(testbed, { [label]: scope }, name).then(
        () => assert.fail('the call resolved'),
        (error: unknown) => error,
      );

      // Assert
      assert.ok(failure instanceof NameConflictError, String(failure));
      assert.equal(failure.takenName, name);
      assert.deepEqual(await labelled(client, scope), []);
    }),
);

void test.each(
  [
    {
      result:
        'the image of a container nor those of its lease and its reaper gives the container',
      act: async (testbed: DockerTestbed) => {
        await using container = await testbed.start({
          Image: image,
          Cmd: ['sleep', '600'],
        });
        assert.equal((await container.exec({ Cmd: ['true'] })).exitCode, 0);
      },
    },
    {
      result: 'the image of a lease nor that of a reaper gives a volume',
      act: async (testbed: DockerTestbed) => {
        await using volume = await testbed.volume();
        const client = await testbed.client();
        assert.ok(await client.volumes.find(volume.name));
      },
    },
  ],
  ({ result, act }) =>
    test(
      `an engine that has neither ${result}`,
      {
        skip:
          process.platform === 'linux'
            ? proxyless
            : 'a folder of this machine does not share a socket with a container',
      },
      async () => {
        // Arrange
        await using directory = await new TemporaryFiles().directory(
          'zukhruf-empty-engine-',
          { parent: '/tmp' },
        );
        const socket = `unix://${join(directory.path, 'docker.sock')}`;
        await using _engine = await new DockerTestbed({
          environment: process.env,
        }).start(
          {
            Image: 'docker:28.5.2-dind',
            Cmd: [
              'dockerd',
              '--host=unix:///engine/docker.sock',
              '--host=unix:///var/run/docker.sock',
              `--group=${process.getgid?.() ?? 0}`,
            ],
            HostConfig: {
              Privileged: true,
              Binds: [`${directory.path}:/engine`],
            },
          },
          {
            wait: {
              until: forLogMessage('API listen on', { times: 2 }),
              timeout: 120_000,
            },
          },
        );
        await using inner = await Docker.connect({
          clock: globalThis,
          host: socket,
        });
        assert.deepEqual(await inner.images.list(), []);
        const testbed = new DockerTestbed({
          environment: {
            ...process.env,
            DOCKER_CONTEXT: undefined,
            DOCKER_HOST: socket,
          },
        });

        // Act + Assert
        await act(testbed);
      },
    ),
);
