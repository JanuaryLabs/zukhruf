import { randomUUID } from 'node:crypto';

import {
  type ContainerSummary,
  Docker,
  type HostConfig,
} from '@zukhruf/docker';
import { DockerLeases } from '@zukhruf/docker-lease';

import { IMAGES } from './images.ts';
import { TEST_LABEL } from './labels.ts';

/** Why a test with a relay cannot run: the relay needs an engine on a Unix socket. */
export const skip = await (async () => {
  await using docker = await Docker.connect({
    clock: globalThis,
    environment: process.env,
  });
  return docker.host.startsWith('unix://')
    ? false
    : `the engine ${docker.host} has no Unix socket here`;
})();

/** One test's client of the shared engine. Its label is its own, and its disposal removes what has the label. */
export async function engine(signal: AbortSignal) {
  const docker = await Docker.connect({
    clock: globalThis,
    environment: process.env,
    signal,
  });
  for (const image of Object.values(IMAGES))
    if ((await docker.images.inspect(image, { signal })) === undefined)
      await docker.images.pull(image, { signal });
  // Without TEST_LABEL, because it is none of the containers that a test counts.
  const lease = await new DockerLeases({ docker, image: IMAGES.lease }).hold({
    signal,
  });
  const run = randomUUID();
  const labels = { [TEST_LABEL]: run };
  const filters = { label: [`${TEST_LABEL}=${run}`] };
  const containers = (): Promise<ContainerSummary[]> =>
    docker.containers.list({ all: true, filters });
  const volumes = () => docker.volumes.list({ filters });
  const networks = () => docker.networks.list({ filters });
  const images = () => docker.images.list({ filters });
  return {
    docker,
    run,
    labels,
    /** Ends a container with this process, also after a SIGKILL. */
    withProcess: {
      AutoRemove: true,
      PidMode: `container:${lease.id}`,
    } satisfies HostConfig,
    containers,
    /** What is left of the kinds that have no process. */
    objects: async () => [
      ...(await volumes()).map(({ Name }) => Name),
      ...(await networks()).map(({ Name }) => Name),
      ...(await images()).map(({ Id }) => Id),
    ],
    async [Symbol.asyncDispose]() {
      for (const { Id } of await containers())
        await (
          await docker.containers.find(Id)
        )?.remove({ force: true, v: true });
      for (const { Name } of await volumes())
        await (await docker.volumes.find(Name))?.remove();
      for (const { Id } of await networks())
        await (await docker.networks.find(Id))?.remove();
      for (const { Id } of await images())
        await docker.images.remove(Id, { force: true });
      await lease[Symbol.asyncDispose]();
      await docker[Symbol.asyncDispose]();
    },
  };
}

export type Scene = Awaited<ReturnType<typeof engine>>;
