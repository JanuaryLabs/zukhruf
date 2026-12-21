import { type Tree, formatFiles, joinPathFragments } from '@nx/devkit';

import { appPackageVersions } from '../../generators/versions.ts';
import { projectRootsWith, raiseDeclaredPins } from '../workspace.ts';

const name = 'move-backends-to-sdk-it-field-builder';

const sdkItHono = '@sdk-it/hono';

/**
 * #9136: node-app writes @sdk-it/* 0.53.17, whose validate() is a field
 * builder (sdk-it 0.53.15). The packageJsonUpdates entry moves @sdk-it/cli and
 * @sdk-it/openapi in the root, but node-app pins @sdk-it/hono in the backend
 * alone, and nx migrate writes the root package.json only, so
 * move-peers-in-project-manifests, which follows the root, leaves the backend
 * on its old @sdk-it/hono beside the 0.53.17 that @sdk-it/openapi brings. In
 * each backend node-app wrote (a project with sdk-it.config.ts), a declared
 * @sdk-it/hono below node-app's pin moves to it, in its section and never
 * down.
 *
 * The routes node-app, pair and auth write hold no { select, against } field,
 * so no generated file changes. Nx does not run sdk-it's own use-field-builder
 * migration for such a backend: it collects a package's migrations only for a
 * package the root package.json declares (nx 24.1.1 migrate.js
 * filterPackageJsonUpdates, shouldApplyPackageUpdate), so a moved backend is
 * given the rewrite its own routes need as a next step.
 */
export default async function moveBackendsToSdkItFieldBuilder(
  tree: Tree,
): Promise<{ nextSteps: string[] }> {
  const nextSteps = projectRootsWith(tree, 'sdk-it.config.ts').flatMap(
    (root) => {
      const moves = raiseDeclaredPins(
        tree,
        joinPathFragments(root, 'package.json'),
        { [sdkItHono]: appPackageVersions[sdkItHono] },
      ).map((move) => `${name}: ${move}`);
      return moves.length > 0
        ? [
            ...moves,
            `${name}: ${root} rewrite each { select: payload.<source>.<name>, against: schema } field of validate() in its routes as payload.<source>('<name>', schema), and { select: payload.body, against: schema } as payload.body(schema): sdk-it's analysis fails on the old form since @sdk-it/hono 0.53.15 (its README, "Migrating to the field builder")`,
          ]
        : [];
    },
  );
  await formatFiles(tree);
  return { nextSteps };
}
