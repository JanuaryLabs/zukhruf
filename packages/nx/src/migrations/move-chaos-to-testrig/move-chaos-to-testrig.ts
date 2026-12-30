import type { Tree } from '@nx/devkit';

import { movePackage } from '../moved-package.ts';

/**
 * #9618: @zukhruf/chaos is @testrig/chaos, from the testrig repo, with the
 * same exports. move-parameterized-test-to-testrig gave the pre-push hook the
 * scope @testrig.
 */
export default function moveChaosToTestrig(
  tree: Tree,
): Promise<{ nextSteps: string[] }> {
  return movePackage(tree, 'move-chaos-to-testrig', {
    from: '@zukhruf/chaos',
    to: '@testrig/chaos',
    version: '0.1.2',
  });
}
