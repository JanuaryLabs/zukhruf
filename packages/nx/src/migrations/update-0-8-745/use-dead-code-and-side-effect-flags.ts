import type { Tree } from '@nx/devkit';

import { addCompilerOptions } from '../compiler-options.ts';

/**
 * The root tsconfig.base.json gets `"allowUnreachableCode": false`,
 * `"allowUnusedLabels": false` and `"noUncheckedSideEffectImports": true`, as
 * the tsconfig.base.json of init does now (#9839): the compiler refuses code
 * that never runs, a label that nothing jumps to, which is often an object
 * key in a wrong place, and an `import './x'` of a file that does not exist.
 */
export default function useDeadCodeAndSideEffectFlags(tree: Tree): {
  nextSteps: string[];
} {
  return addCompilerOptions(tree, 'use-dead-code-and-side-effect-flags', [
    {
      name: 'allowUnreachableCode',
      value: false,
      otherwise: 'the compiler then lets code that never runs through.',
    },
    {
      name: 'allowUnusedLabels',
      value: false,
      otherwise: 'the compiler then lets a label that nothing uses through.',
    },
    {
      name: 'noUncheckedSideEffectImports',
      value: true,
      otherwise:
        'the compiler then lets an import for its side effects through when its file does not exist.',
    },
  ]);
}
