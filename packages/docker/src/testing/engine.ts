import { Docker, DockerEngineError } from '../index.ts';

export const TEST_LABEL = 'dev.zukhruf.docker.test';
export const IMAGE = 'alpine:3';

let pruned: Promise<void> | undefined;

/**
 * Deletes the test networks that a killed run left. A 409 is another prune of
 * containers or networks on the engine: the next run deletes what this one leaves.
 */
async function pruneLeftNetworks(docker: Docker): Promise<void> {
  try {
    await docker.networks.prune({
      // A test runs at most 300 s (the timeout of @zukhruf/nx's test.json), so an older network has no live test.
      filters: { label: [TEST_LABEL], until: ['5m'] },
    });
  } catch (error) {
    if (!(error instanceof DockerEngineError && error.status === 409)) {
      throw error;
    }
  }
}

/**
 * The engine that the environment of the test run selects, with `image` on it.
 * The signal, such as `t.signal`, stops the connection and the pull.
 */
export async function connect(
  image: string,
  signal: AbortSignal,
): Promise<Docker> {
  const docker = await Docker.connect({
    clock: globalThis,
    environment: process.env,
    signal,
  });
  if (!(await docker.images.inspect(image, { signal }))) {
    await docker.images.pull(image, { signal });
  }
  pruned ??= pruneLeftNetworks(docker);
  await pruned;
  return docker;
}

/** Removes each container with the label of this test run, with its anonymous volumes. */
export async function removeLabeled(
  docker: Docker,
  run: string,
): Promise<void> {
  const left = await docker.containers.list({
    all: true,
    filters: { label: [`${TEST_LABEL}=${run}`] },
  });
  for (const summary of left) {
    const container = await docker.containers.find(summary.Id);
    await container?.remove({ force: true, v: true });
  }
}
