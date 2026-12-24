import assert from 'node:assert/strict';
import { join } from 'node:path';

import { Docker } from '@zukhruf/docker';
import { DockerOwner } from '@zukhruf/docker-reaper';
import { TemporaryFiles } from '@zukhruf/fs';

import { IMAGES } from './engine.ts';

const DIND_IMAGE = 'docker:29.9.3-dind';

/** A dockerd in a container of `outer`, with a client and an owner on it. */
export async function engineOfItsOwn(
  outer: DockerOwner,
  signal: AbortSignal,
  { imageStore = 'containerd' }: { imageStore?: 'containerd' | 'classic' } = {},
) {
  const { docker } = outer;
  if ((await docker.images.inspect(DIND_IMAGE, { signal })) === undefined)
    await docker.images.pull(DIND_IMAGE, { signal });
  await using stack = new AsyncDisposableStack();
  const { path } = stack.use(
    await new TemporaryFiles().directory('compose-stack-engine-'),
  );
  const { container } = stack.use(
    await outer.container(
      {
        Image: DIND_IMAGE,
        Entrypoint: ['sleep'],
        Cmd: ['infinity'],
        HostConfig: {
          Privileged: true,
          Init: true,
          Binds: [`${path}:${path}`],
        },
      },
      { signal, firstProcess: true },
    ),
  );
  await container.start();
  const host = `unix://${join(path, 'docker.sock')}`;
  const { exitCode, output } = await container.exec(
    {
      Cmd: [
        'sh',
        '-c',
        `dockerd --feature containerd-snapshotter=${String(imageStore === 'containerd')} --group ${process.getgid?.() ?? 0} --host ${host} > /tmp/engine.log 2>&1 &
        until docker --host ${host} info > /dev/null 2>&1; do
          kill -0 $! || { cat /tmp/engine.log; exit 1; }
          sleep 0.1
        done`,
      ],
    },
    { signal },
  );
  assert.equal(exitCode, 0, output);
  const inner = stack.use(await Docker.connect({ clock: globalThis, host }));
  await inner.images.load(await docker.images.save(Object.values(IMAGES)));
  const owner = stack.use(
    new DockerOwner({ docker: inner, images: IMAGES, clock: globalThis }),
  );
  const disposal = stack.move();
  return {
    docker: inner,
    owner,
    [Symbol.asyncDispose]: () => disposal.disposeAsync(),
  };
}
