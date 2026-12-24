import { randomBytes } from 'node:crypto';

import type { Container, Docker } from '@zukhruf/docker';

import { DockerOwner } from '../index.ts';
import { IMAGES } from './images.ts';
import { OWNER_LABEL } from './labels.ts';
import { STAY, owner } from './owner-process.ts';
import { findReaper } from './reapers.ts';
import { nextLine } from './waits.ts';

/** The id of a lease that the engine does not know, as the one of an owner that ended. */
export const endedOwner = () => randomBytes(32).toHex();

/**
 * Runs `body` in a process that has `owner`, ends its reaper, and kills it. So
 * nobody removes what it created. Gives the labels of that owner.
 */
export async function killedOwner(
  docker: Docker,
  body: string,
  signal: AbortSignal,
  end = (reaper: Container) => reaper.kill(),
) {
  await using child = await owner(
    `const Labels = await owner.labels(); ${body}
     console.log(Labels[${JSON.stringify(OWNER_LABEL)}]); ${STAY}`,
    { labels: {} },
    signal,
    { DOCKER_HOST: docker.host },
  );
  const id = await nextLine(child.lines()[Symbol.asyncIterator]());
  const Labels = { [OWNER_LABEL]: id };
  const reaper = await findReaper(docker, Labels);
  // A process that runs would start a new reaper.
  child.signal('SIGSTOP');
  await end(reaper);
  child.signal('SIGKILL');
  await child.ended;
  return Labels;
}

/** Ends an owner whose reaper then starts one for each orphan, and waits until the reaper of that owner is gone. */
export async function reap(
  { docker, labels }: { docker: Docker; labels: Record<string, string> },
  signal: AbortSignal,
  images = IMAGES,
) {
  const mine = new DockerOwner({ docker, images, labels, clock: globalThis });
  const reaper = await findReaper(docker, await mine.labels());
  await mine[Symbol.asyncDispose]();
  while ((await docker.containers.find(reaper.id)) !== undefined)
    signal.throwIfAborted();
}
