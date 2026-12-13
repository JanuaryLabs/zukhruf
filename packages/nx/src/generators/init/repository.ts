import { type Tree, updateJson } from '@nx/devkit';

import type { RootPackageJson } from './root-package-json.ts';

/**
 * Sets the root package.json `repository` to the GitHub URL of the repo, so
 * that a public library can copy it (ADR 0032). A `repository` that is there
 * stays as it is.
 */
export function writeRepository(tree: Tree, url: string): void {
  updateJson(tree, 'package.json', (packageJson: RootPackageJson) => {
    packageJson.repository ??= { type: 'git', url };
    return packageJson;
  });
}
