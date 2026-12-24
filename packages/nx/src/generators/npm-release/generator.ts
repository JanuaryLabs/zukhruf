import {
  type NxJsonConfiguration,
  type Tree,
  formatFiles,
  logger,
  readJson,
  writeJson,
} from '@nx/devkit';

import { checkAndTestPath } from '../dokploy/files.ts';
import {
  affectedRangeStep,
  libraryCheckAndTestYml,
  releaseConfig,
  releaseYml,
  zizmorYml,
} from './files.ts';

/**
 * Nx's `extends` is a shallow merge, so a `release` key of nx.json hides the
 * whole block of the release config, and nx.json extends one file only.
 */
function extendReleaseConfig(tree: Tree): void {
  const nxJson = readJson<NxJsonConfiguration>(tree, 'nx.json');
  if (Object.hasOwn(nxJson, 'release')) {
    throw new Error(
      `nx.json has a "release" key, which hides the release block of ${releaseConfig}: Nx's extends is a shallow merge. Remove "release" from nx.json and run the generator again.`,
    );
  }
  if (nxJson.extends === releaseConfig) return;
  if (nxJson.extends !== undefined) {
    throw new Error(
      `nx.json has "extends": ${JSON.stringify(nxJson.extends)}, and Nx extends one file only, so it cannot extend ${releaseConfig} too. Remove "extends" from nx.json and run the generator again.`,
    );
  }
  const { $schema, ...rest } = nxJson;
  writeJson(
    tree,
    'nx.json',
    $schema === undefined
      ? { extends: releaseConfig, ...rest }
      : { $schema, extends: releaseConfig, ...rest },
  );
}

/**
 * The CI and the npm release of a library repo: release.yml releases each
 * push to main through zukhruf's actions, check-and-test.yml checks what
 * changed, zizmor audits both, and nx.json extends the shared release policy. Each file is
 * written once: a second run changes nothing and keeps the repo's edits
 * (ADR 0031).
 */
export default async function npmReleaseGenerator(tree: Tree): Promise<void> {
  extendReleaseConfig(tree);

  if (tree.exists(checkAndTestPath)) {
    logger.warn(
      `${checkAndTestPath} is there, so npm-release keeps it. A repo that releases each push needs tested-tags: '' on its affected-range step, because a release tag can be on a commit that CI has not checked:\n${affectedRangeStep}`,
    );
  }
  for (const [path, content] of [
    ['.github/workflows/release.yml', releaseYml],
    [checkAndTestPath, libraryCheckAndTestYml],
    ['.github/zizmor.yml', zizmorYml],
  ] as const) {
    if (!tree.exists(path)) {
      tree.write(path, content);
    }
  }

  await formatFiles(tree);
}
