import { randomUUID } from 'node:crypto';

import { Docker } from '../index.ts';
import { holdReaper, processRun } from './reaper.ts';

export const TEST_LABEL = 'dev.zukhruf.docker.test';
export const IMAGE = 'alpine:3';

/**
 * A run value of one test, `<processRun>-<uuid>`, for the TEST_LABEL of its
 * objects and the `zukhruf-test-<run>` names of its networks and tags. It
 * resolves once this process holds its reaper, which removes the objects of
 * the process's values when the process ends (testing ADR 0020, item 11:
 * hold before labelling). The signal, such as `t.signal`, ends only the wait.
 */
export async function heldRun(signal: AbortSignal): Promise<string> {
  await holdReaper(signal);
  return `${processRun}-${randomUUID()}`;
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
