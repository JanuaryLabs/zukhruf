import type { Docker } from '@zukhruf/docker';

import type { Scene } from './engine.ts';
import { IMAGE, SLEEP } from './images.ts';

/** Removes a container as somebody outside of the package does. */
export async function removeOutside(docker: Docker, id: string | undefined) {
  if (id === undefined) throw new Error('there is no container to remove');
  await (await docker.containers.find(id))?.remove({ force: true });
}

/** A volume with `Labels`, and a container of somebody else that uses it. */
export async function volumeInUse(
  docker: Docker,
  Labels: Record<string, string>,
  labels: Record<string, string>,
) {
  const volume = await docker.volumes.create({ Labels });
  const user = await docker.containers.create({
    ...SLEEP,
    Labels: labels,
    HostConfig: {
      Mounts: [{ Type: 'volume', Source: volume.name, Target: '/data' }],
    },
  });
  return { volume, user };
}

/** Containers of somebody else that start and go, one after the other, until the disposal. */
export function traffic(docker: Docker, Labels: Record<string, string>) {
  const stop = new AbortController();
  let gone = 0;
  const ended = (async () => {
    while (!stop.signal.aborted) {
      const container = await docker.containers.create({
        Image: IMAGE,
        Cmd: ['true'],
        Labels,
      });
      await container.start();
      await container.remove({ force: true });
      gone++;
    }
  })();
  return {
    /** How many are gone. */
    gone: () => gone,
    async [Symbol.asyncDispose]() {
      stop.abort();
      await ended;
    },
  };
}

export async function volume(
  { docker, labels }: Scene,
  own: Record<string, string>,
) {
  const { name } = await docker.volumes.create({
    Labels: { ...labels, ...own },
  });
  return async () => (await docker.volumes.find(name)) !== undefined;
}

export async function container(
  { docker, labels }: Scene,
  own: Record<string, string>,
) {
  const created = await docker.containers.create({
    ...SLEEP,
    Labels: { ...labels, ...own },
  });
  const stays = async () =>
    (await docker.containers.find(created.id)) !== undefined;
  return { created, stays };
}
