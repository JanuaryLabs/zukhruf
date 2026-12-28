import type { Tree } from '@nx/devkit';

import { composePath } from '../generators/compose.ts';
import { generatedFile } from './generator-tree.ts';

/**
 * Brings the services that today's node-app wrote back to those of 0.8.861,
 * whose watch kept no compile cache. An environment that had no other variable
 * goes.
 */
export function restoreWatchWithoutCompileCache(tree: Tree): void {
  tree.write(
    composePath,
    generatedFile(tree, composePath)
      .replaceAll(/^ {6}NODE_COMPILE_CACHE: .*\n/gm, '')
      .replaceAll(/^ {4}environment:\n(?! {6})/gm, ''),
  );
}
