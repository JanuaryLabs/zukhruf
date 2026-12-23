import assert from 'node:assert/strict';

import type { Container, Docker } from '@zukhruf/docker';

import { SLEEP } from './images.ts';

/** A container that runs and belongs to no owner, as one that many processes share. */
export async function sharedServer(
  { docker, labels }: { docker: Docker; labels: Record<string, string> },
  body: { Image: string; Env?: string[]; Cmd?: string[] } = SLEEP,
) {
  const container = await docker.containers.create({ ...body, Labels: labels });
  await container.start();
  return container;
}

/** The output of a script in the container, which must succeed. */
export async function sh(
  container: Container,
  script: string,
  signal: AbortSignal,
) {
  const { exitCode, output } = await container.exec(
    { Cmd: ['sh', '-c', script] },
    { signal },
  );
  assert.equal(exitCode, 0, output);
  return output;
}
