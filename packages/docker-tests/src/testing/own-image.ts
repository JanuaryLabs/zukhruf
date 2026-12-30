import { randomUUID } from 'node:crypto';

import type { Docker } from '@zukhruf/docker';

import { ownerLabels } from './engine.ts';

export interface OwnImageOptions {
  /** The platform of the image, such as `linux/amd64`. By default the one of the engine. */
  platform?: string;
  signal: AbortSignal;
}

/**
 * Builds an image `name` that goes with this test process. Its content is of
 * this call only, so no other test gives its ID a second name. No container of
 * it can start.
 *
 * A test gives a name to such an image, not to a public one: a name has no
 * labels, so the reaper finds it only by the owner's labels of its image, and a
 * killed test process would leave a second name of a public image.
 */
export async function ownImage(
  docker: Docker,
  name: string,
  options: OwnImageOptions,
): Promise<void> {
  await docker.images.build(
    {
      files: [
        {
          path: 'Dockerfile',
          data: 'FROM scratch\nCOPY run /run\nCMD ["/run"]\n',
        },
        { path: 'run', data: randomUUID() },
      ],
    },
    { ...options, t: name, labels: await ownerLabels(options.signal) },
  );
}
