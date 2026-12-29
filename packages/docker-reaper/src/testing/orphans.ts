import { randomBytes } from 'node:crypto';

import type { Docker } from '@zukhruf/docker';

import { DockerOwner } from '../index.ts';
import { IMAGES } from './images.ts';
import { findReaper } from './reapers.ts';

/** The id of a lease that the engine does not know, as the one of an owner that ended. */
export const endedOwner = () => randomBytes(32).toHex();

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
