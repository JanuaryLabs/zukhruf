import type { Docker } from '@zukhruf/docker';

import type { Scene } from './engine.ts';
import { SLEEP } from './images.ts';

/** Removes a container as somebody outside of the package does. */
export async function removeOutside(docker: Docker, id: string | undefined) {
  if (id === undefined) throw new Error('there is no container to remove');
  await (await docker.containers.find(id))?.remove({ force: true });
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
  { docker, labels, withProcess }: Scene,
  own: Record<string, string>,
) {
  const created = await docker.containers.create({
    ...SLEEP,
    Labels: { ...labels, ...own },
    HostConfig: withProcess,
  });
  const stays = async () =>
    (await docker.containers.find(created.id)) !== undefined;
  return { created, stays };
}
