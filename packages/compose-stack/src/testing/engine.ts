import { randomUUID } from 'node:crypto';

import { Docker } from '@zukhruf/docker';
import { DockerOwner } from '@zukhruf/docker-reaper';

export const IMAGE = 'busybox:1.37.0';

export const IMAGES = { lease: IMAGE, reaper: 'docker:28.5.2-cli' };

const TEST_LABEL = 'dev.zukhruf.compose-stack.test';

/** Why a test cannot run whose engine must reach a port or a folder of this machine. */
export const skipRemote = await (async () => {
  await using docker = await Docker.connect({
    clock: globalThis,
    environment: process.env,
  });
  return process.platform === 'linux' && docker.host.startsWith('unix://')
    ? false
    : `the engine ${docker.host} does not share this machine's network and folders`;
})();

/** The owner of what stays longer than a stack. It ends with the test process, also when that is killed. */
export const processOwner = new DockerOwner({
  docker: await Docker.connect({
    clock: globalThis,
    environment: process.env,
  }),
  images: IMAGES,
  clock: globalThis,
});

/** One test's owner on the shared engine, and what the engine has of its stacks. */
export async function engine(signal: AbortSignal) {
  await using stack = new AsyncDisposableStack();
  const docker = stack.use(
    await Docker.connect({
      clock: globalThis,
      environment: process.env,
      signal,
    }),
  );
  for (const image of Object.values(IMAGES))
    if ((await docker.images.inspect(image, { signal })) === undefined)
      await docker.images.pull(image, { signal });
  const labels = { [TEST_LABEL]: randomUUID() };
  const owner = stack.use(
    new DockerOwner({ docker, images: IMAGES, labels, clock: globalThis }),
  );
  const disposal = stack.move();
  return {
    docker,
    labels,
    owner,
    ...objects(docker, labels),
    [Symbol.asyncDispose]: () => disposal.disposeAsync(),
  };
}

/** What `docker` has of the stacks whose owner has `labels`, as somebody who looks at the engine sees it. */
export function objects(docker: Docker, labels: Record<string, string>) {
  const own = Object.entries(labels).map((label) => label.join('='));
  const filters = { label: [...own, 'com.docker.compose.project'] };
  const all = async () =>
    (await docker.containers.list({ all: true, filters })).map(
      ({ Id, Labels, Image }) => ({
        id: Id,
        image: Image,
        project: Labels?.['com.docker.compose.project'] ?? '',
        service: Labels?.['com.docker.compose.service'] ?? '',
      }),
    );
  /** The services of the files, so not the ingress, which each stack has. */
  const containers = async () =>
    (await all()).filter(({ service }) => service !== 'ingress');
  const networks = async () =>
    (await docker.networks.list({ filters })).map(({ Name, Labels }) => ({
      name: Name,
      project: Labels?.['com.docker.compose.project'] ?? '',
    }));
  const volumes = async () =>
    (await docker.volumes.list({ filters })).map(({ Name }) => Name);
  const images = async () =>
    (await docker.images.list({ filters: { label: own } })).flatMap(
      ({ Id, RepoTags = [] }) => (RepoTags.length === 0 ? [Id] : RepoTags),
    );
  return {
    containers,
    /** With the ingress. */
    all,
    networks,
    volumes,
    images,
    /** What is left of the stacks. The built images stay until the owner ends. */
    left: async () => [
      ...(await all()).map(({ service }) => service),
      ...(await networks()).map(({ name }) => name),
      ...(await volumes()),
    ],
  };
}

/** Waits until the engine has nothing more of the stacks, no image either. At the end of the test's time it prints what is left. */
export async function gone(
  { left, images }: ReturnType<typeof objects>,
  signal: AbortSignal,
) {
  for (;;) {
    const rest = [...(await left()), ...(await images())];
    if (rest.length === 0) return;
    if (signal.aborted) {
      // The runner reports the time limit and drops an error that comes after it.
      console.error(`The engine still has: ${rest.join(', ')}`);
      throw signal.reason;
    }
  }
}
