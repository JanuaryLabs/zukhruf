import type { Tree } from '@nx/devkit';

import { composePath } from '../generators/compose.ts';
import { localImage } from '../generators/node-app/image/compose-service.ts';
import { generatedFile } from './generator-tree.ts';

/**
 * Gives the services of `apps/backend` and `packages/db` of a workspace of
 * `@acme` the images of 0.8.850, whose names had the scope and no project of
 * Compose.
 */
export function restoreSharedImages(tree: Tree): void {
  tree.write(
    composePath,
    generatedFile(tree, composePath)
      .replaceAll(localImage('backend'), 'acme-backend')
      .replaceAll(localImage('migrate'), 'acme-db-migrate'),
  );
}
