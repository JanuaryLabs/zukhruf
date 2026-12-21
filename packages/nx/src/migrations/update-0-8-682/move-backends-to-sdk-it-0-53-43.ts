import { type Tree, formatFiles, joinPathFragments } from '@nx/devkit';

import { appPackageVersions } from '../../generators/versions.ts';
import { projectRootsWith, raiseDeclaredPins } from '../workspace.ts';

const name = 'move-backends-to-sdk-it-0-53-43';

const sdkItHono = '@sdk-it/hono';

/**
 * #9477: node-app writes @sdk-it/* 0.53.43, whose packages peer on
 * @typescript/native ~7.1.2. The packageJsonUpdates entry moves @sdk-it/cli
 * and @sdk-it/openapi in the root, but node-app pins @sdk-it/hono in the
 * backend alone, and nx migrate writes the root package.json only. So in each
 * backend node-app wrote (a project with sdk-it.config.ts), a declared
 * @sdk-it/hono below node-app's pin moves to it, in its section and never
 * down. sdk-it ships no migration after 0.53.15, so no route changes.
 */
export default async function moveBackendsToSdkIt05343(
  tree: Tree,
): Promise<{ nextSteps: string[] }> {
  const nextSteps = projectRootsWith(tree, 'sdk-it.config.ts').flatMap((root) =>
    raiseDeclaredPins(tree, joinPathFragments(root, 'package.json'), {
      [sdkItHono]: appPackageVersions[sdkItHono],
    }).map((move) => `${name}: ${move}`),
  );
  await formatFiles(tree);
  return { nextSteps };
}
