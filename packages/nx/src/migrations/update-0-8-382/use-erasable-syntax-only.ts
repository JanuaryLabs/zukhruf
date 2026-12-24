import type { Tree } from '@nx/devkit';

import { addCompilerOptions } from '../compiler-options.ts';

/**
 * The root tsconfig.base.json gets `"erasableSyntaxOnly": true`, as the
 * tsconfig.base.json of init does now: Node's type stripping cannot erase
 * enums, namespaces and parameter properties, and the compiler then refuses
 * them, so zukhruf/no-enum can go.
 */
export default function useErasableSyntaxOnly(tree: Tree): {
  nextSteps: string[];
} {
  return addCompilerOptions(tree, 'use-erasable-syntax-only', [
    {
      name: 'erasableSyntaxOnly',
      value: true,
      otherwise:
        "the compiler then lets enums, namespaces and parameter properties through, which Node's type stripping cannot erase.",
    },
  ]);
}
