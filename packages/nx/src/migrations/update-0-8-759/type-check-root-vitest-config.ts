import { type Tree, formatFiles } from '@nx/devkit';

import { typeCheckRootVitestConfig } from '../../generators/react-app/root-vitest-config.ts';
import { hasPlugin } from '../workspace.ts';

/**
 * #8925: the root lint of `@zukhruf/nx/lint` reads the vitest.config.mts that
 * `@nx/vitest` wrote at the workspace root, or the root Vitest or Vite config
 * that it left in place, and no tsconfig included it, so lint stopped with a
 * parse error. This does what react-app does now.
 */
export default async function typeCheckRootVitestConfigMigration(
  tree: Tree,
): Promise<{ nextSteps: string[] }> {
  if (!hasPlugin(tree, '@zukhruf/nx/lint')) return { nextSteps: [] };
  const steps = typeCheckRootVitestConfig(tree);
  await formatFiles(tree);
  return {
    nextSteps: steps.map(
      (step) => `type-check-root-vitest-config: ${step} (#8925, ADR 0022).`,
    ),
  };
}
