import type { Tree } from '@nx/devkit';

import { addLines } from '../../generators/add-lines.ts';
import { toolOutput } from '../../generators/node-app/image/dockerignore.ts';

/** The line that marks a .dockerignore as the one node-app and prisma write. */
const generatedLine = '**/.sdk-it/.project-hash';

/**
 * #9894: a repo with the .dockerignore of node-app and prisma keeps the output
 * of its tests, its type check and its server out of the image's build
 * context, as that file does now. The file itself is the mark, because a repo
 * can have it with no sdk-it.config.ts. Only these lines are added, so another
 * line that the repo removed stays away.
 */
export default function addToolOutputDockerignore(tree: Tree): void {
  const lines = tree.read('.dockerignore', 'utf-8')?.split(/\r?\n/);
  if (!lines?.includes(generatedLine)) return;
  addLines(tree, '.dockerignore', toolOutput);
}
