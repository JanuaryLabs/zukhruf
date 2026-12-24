import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';

import { quote } from 'shlex';

import type { Container } from '@zukhruf/docker';
import { TemporaryFiles } from '@zukhruf/fs';
import { Command, ExitError } from '@zukhruf/process';

import { waitFor } from '../async/index.ts';
import { library, nextLine } from '../testing/child-process.ts';
import { engine, proxyless } from '../testing/current-engine.ts';
import { docker } from '../testing/engine-client.ts';
import { EngineProxy } from '../testing/engine-proxy.ts';
import { JsonObject } from '../testing/json-object.ts';
import { LEASE_IMAGE, REAPER_IMAGE } from './images.ts';
import { DockerTestbed, forLogMessage } from './index.ts';
import { processOwner } from './testbed.ts';

const image = 'alpine:latest';
const STEP_FOLDER_LABEL = 'dev.zukhruf.docker-reaper.step-folder.v1';

const skip =
  process.platform === 'win32'
    ? 'Windows has no sh for the ssh that has the key of the test'
    : false;

const engineWithSshd = [
  'apk add --no-cache openssh-server > /dev/null',
  'ssh-keygen -A > /dev/null',
  'mkdir -p /root/.ssh',
  'printf "%s\\n" "$KEY" > /root/.ssh/authorized_keys',
  '/usr/sbin/sshd -o AllowTcpForwarding=yes -o AllowStreamLocalForwarding=yes',
  'exec dockerd-entrypoint.sh dockerd --host=unix:///var/run/docker.sock',
].join(' && ');

/**
 * An SSH engine of its own, whose host is the inside of a container with no
 * folder of this machine in it, because its reaper deletes folders of its
 * host. No test here may leave a deletion to a reaper of another engine.
 *
 * The way to its sshd is the second copy of sshEngineHost() in
 * process-connection.integration.test.ts, whose server gives the engine of
 * this process. Here the options of ssh are arguments, not a config file.
 * Mirror each fix in both.
 */
async function throwawayEngine() {
  await using owned = new AsyncDisposableStack();
  const scratch = owned.use(
    await new TemporaryFiles().directory('zukhruf-throwaway-'),
  );
  const key = join(scratch.path, 'id_ed25519');
  const keygen = await new Command(
    'ssh-keygen',
    ['-q', '-t', 'ed25519', '-N', '', '-f', key],
    { env: process.env, clock: globalThis },
  ).run();
  if (keygen.exitCode !== 0) throw new ExitError('ssh-keygen', keygen);
  const server = owned.use(
    await new DockerTestbed({ environment: process.env }).serve(
      {
        Image: 'docker:28.5.2-dind',
        Entrypoint: ['sh', '-c', engineWithSshd],
        Env: [`KEY=${(await readFile(`${key}.pub`, 'utf8')).trim()}`],
        HostConfig: { Privileged: true },
      },
      {
        internalPort: 22,
        wait: { until: forLogMessage('API listen on'), timeout: 120_000 },
      },
    ),
  );
  const { container, host, port } = server;
  const hostKey = await container.exec({
    Cmd: ['cat', '/etc/ssh/ssh_host_ed25519_key.pub'],
  });
  const knownHosts = join(scratch.path, 'known_hosts');
  await writeFile(knownHosts, `[${host}]:${port} ${hostKey.stdout.trim()}\n`);
  const bin = join(scratch.path, 'bin');
  await mkdir(bin);
  const path = process.env.PATH ?? '';
  const options = [
    'IdentitiesOnly=yes',
    'IdentityAgent=none',
    'StrictHostKeyChecking=yes',
    `UserKnownHostsFile=${knownHosts}`,
  ].map((option) => `-o ${quote(option)}`);
  await writeFile(
    join(bin, 'ssh'),
    `#!/bin/sh\nPATH=${quote(path)} exec ssh -F /dev/null -i ${quote(key)} ${options.join(' ')} "$@"\n`,
    { mode: 0o755 },
  );
  const environment = {
    ...process.env,
    DOCKER_CONTEXT: undefined,
    DOCKER_HOST: `ssh://root@${host}:${port}/var/run/docker.sock`,
    PATH: `${bin}:${path}`,
  };
  const testbed = new DockerTestbed({ environment });
  const client = await testbed.client();
  const images = [image, LEASE_IMAGE, REAPER_IMAGE];
  for (const name of images)
    if ((await docker.images.inspect(name)) === undefined)
      await docker.images.pull(name);
  await client.images.load(await docker.images.save(images));
  const disposal = owned.move();
  return {
    environment,
    testbed,
    client,
    host: container,
    [Symbol.asyncDispose]: () => disposal.disposeAsync(),
  };
}

/** Whether the host of a throwaway engine has `path`. */
async function has(host: Container, path: string): Promise<boolean> {
  return (await host.exec({ Cmd: ['test', '-e', path] })).exitCode === 0;
}

test(
  'a killed process leaves no directory, also not one with a folder that root of a container locked',
  { skip },
  async (t) => {
    // Arrange
    await using at = await throwawayEngine();
    await using child = await new Command(
      process.execPath,
      [
        '--input-type=module',
        '--eval',
        `
          import { DockerTestbed } from ${library};
          const testbed = new DockerTestbed({ environment: process.env });
          const directory = await testbed.directory();
          await directory.writeFile('file.txt', 'owned');
          const { exitCode, output } = await testbed.run({
            Image: '${image}',
            Cmd: ['sh', '-c', 'mkdir -p /fixture/locked/inner && touch /fixture/locked/inner/file && chmod 000 /fixture/locked'],
            HostConfig: { Mounts: [{ Type: 'bind', Source: directory.path, Target: '/fixture' }] },
          });
          if (exitCode !== 0) throw new Error(output);
          console.log(directory.path);
          setInterval(() => {}, 60_000);
        `,
      ],
      { name: 'test process', env: at.environment, clock: globalThis },
    ).start({ stdin: 'ignore', stderr: 'inherit' });
    const path = await nextLine(child.lines()[Symbol.asyncIterator]());
    assert.notEqual(path, '');
    assert.equal(await has(at.host, `${path}/locked/inner/file`), true);

    // Act
    child.signal('SIGKILL');
    await child.ended;

    // Assert
    await waitFor(
      async () => {
        assert.equal(await has(at.host, path), false);
        assert.deepEqual(await at.client.volumes.list(), []);
      },
      { signal: t.signal, interval: 200 },
    );
  },
);

test(
  'a disposal over SSH removes the directory and its step',
  { skip },
  async () => {
    // Arrange
    await using at = await throwawayEngine();
    const directory = await at.testbed.directory();
    await directory.writeFile('file.txt', 'owned');
    assert.equal(await has(at.host, `${directory.path}/file.txt`), true);
    assert.equal((await at.client.volumes.list()).length, 1);

    // Act
    await directory[Symbol.asyncDispose]();

    // Assert
    assert.equal(await has(at.host, directory.path), false);
    assert.deepEqual(await at.client.volumes.list(), []);
  },
);

test(
  'a disposal that cannot remove the directory rejects, and the directory goes with the owner of the process',
  { skip },
  async (t) => {
    // Arrange
    await using at = await throwawayEngine();
    const directory = await at.testbed.directory();
    await directory.mkdir('disk');
    const mounted = await at.host.exec({
      Cmd: ['mount', '-t', 'tmpfs', 'none', `${directory.path}/disk`],
    });
    assert.equal(mounted.exitCode, 0, mounted.output);

    // Act
    const disposal = directory[Symbol.asyncDispose]();

    // Assert
    await assert.rejects(disposal, /disk.*busy/is);
    assert.equal(await has(at.host, directory.path), true);
    await (await processOwner(at.testbed))[Symbol.asyncDispose]();
    await waitFor(
      async () => {
        assert.equal(await has(at.host, directory.path), false);
        assert.deepEqual(await at.client.volumes.list(), []);
      },
      { signal: t.signal, interval: 200 },
    );
  },
);

test(
  'a directory of a local engine is recorded before it exists, is for its user only, and its disposal removes it and its step',
  { skip: proxyless },
  async () => {
    // Arrange
    await using proxy = await EngineProxy.start(engine);
    const recorded: { path: unknown; existed: boolean }[] = [];
    proxy.intercept('POST', '/volumes/create', ({ body }) => {
      const path = JsonObject.parse(body)
        .object('Labels')
        .value(STEP_FOLDER_LABEL);
      recorded.push({
        path,
        existed: typeof path === 'string' && existsSync(path),
      });
    });
    const testbed = new DockerTestbed({
      environment: {
        ...process.env,
        DOCKER_CONTEXT: undefined,
        DOCKER_HOST: proxy.host,
      },
    });
    const client = await testbed.client();

    // Act
    const directory = await testbed.directory();
    const { path } = directory;
    const steps = () =>
      client.volumes.list({
        filters: { label: [`${STEP_FOLDER_LABEL}=${path}`] },
      });
    const { mode } = await stat(path);
    const whileItLives = await steps();
    await directory[Symbol.asyncDispose]();

    // Assert
    assert.deepEqual(recorded, [{ path, existed: false }]);
    assert.equal(mode & 0o777, 0o700);
    assert.equal(whileItLives.length, 1);
    assert.equal(existsSync(path), false);
    assert.deepEqual(await steps(), []);
  },
);
