import { type Tree, formatFiles, joinPathFragments, logger } from '@nx/devkit';
import { lt, minVersion, validRange } from 'semver';

import { appPackageVersions } from '../../generators/versions.ts';
import { projectRootsWith, updateJsonIfChanged } from '../workspace.ts';

const name = 'move-backends-to-sdk-it-field-builder';

const sdkItHono = '@sdk-it/hono';

interface Manifest {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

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
 * logged with the rewrite its own routes need.
 *
 * Copy: the pin move is the one of move-backends-to-hono-5 (update-0-8-639,
 * movePins) for @sdk-it/hono alone (#9136, strike 2).
 */
export default async function moveBackendsToSdkItFieldBuilder(
  tree: Tree,
): Promise<void> {
  const target = appPackageVersions[sdkItHono];
  for (const root of projectRootsWith(tree, 'sdk-it.config.ts')) {
    const path = joinPathFragments(root, 'package.json');
    const moves: string[] = [];
    updateJsonIfChanged<Manifest>(tree, path, (manifest) => {
      for (const section of ['dependencies', 'devDependencies'] as const) {
        const version = manifest[section]?.[sdkItHono];
        // A version or range whose lowest version is at or above node-app's
        // pin stays, as does one that is not semver (a path, an alias).
        if (version === undefined || validRange(version) === null) continue;
        const lowest = minVersion(version);
        if (lowest === null || !lt(lowest, target)) continue;
        manifest[section] = { ...manifest[section], [sdkItHono]: target };
        moves.push(`${path} ${sdkItHono} ${version} -> ${target}`);
      }
    });
    for (const move of moves) logger.info(`${name}: ${move}`);
    if (moves.length > 0)
      logger.info(
        `${name}: ${root} rewrite each { select: payload.<source>.<name>, against: schema } field of validate() in its routes as payload.<source>('<name>', schema), and { select: payload.body, against: schema } as payload.body(schema): sdk-it's analysis fails on the old form since @sdk-it/hono 0.53.15 (its README, "Migrating to the field builder")`,
      );
  }
  await formatFiles(tree);
}
