import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';

import { Docker, type EngineApi } from '@zukhruf/docker';
import { TemporaryFiles } from '@zukhruf/fs';

import { skip } from './engine.ts';
import { IMAGES } from './images.ts';

const DIND_IMAGE = 'docker:29.9.3-dind';

/** Why a test with an engine of its own cannot run: it reaches the socket of an engine in a container through a folder. */
export const skipOwnEngine =
  skip === false && process.platform !== 'linux'
    ? 'a folder of this machine does not share a socket with a container'
    : skip;

/**
 * A dockerd with live-restore in a container of its own, with the socket at
 * `socket` in it. `kill()` ends only the daemon, and the containers on it run on.
 * The socket is in `directory`, by default a new one that goes with the engine.
 */
export async function engineOfItsOwn(
  { docker, labels }: { docker: Docker; labels: Record<string, string> },
  {
    directory,
    mountedAt,
    binds = [],
  }: { directory?: string; mountedAt?: string; binds?: readonly string[] },
  signal: AbortSignal,
) {
  if ((await docker.images.inspect(DIND_IMAGE, { signal })) === undefined)
    await docker.images.pull(DIND_IMAGE, { signal });
  await using stack = new AsyncDisposableStack();
  const folder =
    directory ??
    stack.use(await new TemporaryFiles().directory('docker-reaper-')).path;
  const mount = mountedAt ?? folder;
  await mkdir(folder, { recursive: true });
  const container = await docker.containers.create({
    Image: DIND_IMAGE,
    Entrypoint: ['sleep'],
    Cmd: ['infinity'],
    Labels: labels,
    // Init collects the killed daemon, else its pid stays.
    HostConfig: {
      Privileged: true,
      Init: true,
      Binds: [`${folder}:${mount}`, ...binds],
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
  const socket = `unix://${mount}/docker.sock`;
  const boot = () =>
    run(`
      dockerd --live-restore --group ${process.getgid?.() ?? 0} --pidfile /run/engine.pid --host ${socket} > /tmp/engine.log 2>&1 &
      until docker --host ${socket} info > /dev/null 2>&1; do
        kill -0 $! || { cat /tmp/engine.log; exit 1; }
        sleep 0.1
      done`);
  await boot();
  const inner = stack.use(
    await Docker.connect({
      clock: globalThis,
      host: `unix://${join(folder, 'docker.sock')}`,
    }),
  );
  await inner.images.load(await docker.images.save(Object.values(IMAGES)));
  const disposal = stack.move();
  return {
    docker: inner,
    /** The host of the engine: a path in this container is a path of its host. */
    host: container,
    containers: (): Promise<EngineApi.ContainerSummary[]> =>
      inner.containers.list({ all: true }),
    boot,
    kill: () =>
      run(`
        pid=$(cat /run/engine.pid)
        kill -9 $pid
        while kill -0 $pid 2> /dev/null; do sleep 0.05; done
        rm -f /run/engine.pid`),
    [Symbol.asyncDispose]: () => disposal.disposeAsync(),
  };
}
