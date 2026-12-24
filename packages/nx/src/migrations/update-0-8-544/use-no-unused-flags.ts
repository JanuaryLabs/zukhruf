import type { Tree } from '@nx/devkit';

import { addCompilerOptions } from '../compiler-options.ts';

const otherwise =
  'the compiler then lets unused code through, and the lint rule @typescript-eslint/no-unused-vars is off.';

/**
 * The root tsconfig.base.json gets `"noUnusedLocals": true` and
 * `"noUnusedParameters": true`, as the tsconfig.base.json of init does now:
 * the compiler reports unused locals and parameters, and the lint rule
 * @typescript-eslint/no-unused-vars stays off.
 */
export default function useNoUnusedFlags(tree: Tree): {
  nextSteps: string[];
} {
  return addCompilerOptions(tree, 'use-no-unused-flags', [
    { name: 'noUnusedLocals', value: true, otherwise },
    { name: 'noUnusedParameters', value: true, otherwise },
  ]);
}
