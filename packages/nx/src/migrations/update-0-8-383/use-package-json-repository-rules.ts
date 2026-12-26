import { posix } from 'node:path';

import {
  type Tree,
  formatFiles,
  readJson,
  visitNotIgnoredFiles,
} from '@nx/devkit';

import { updateJsonIfChanged } from '../workspace.ts';

const name = 'use-package-json-repository-rules';

const ESLINT_CONFIG = /^eslint\.config\.[cm]?[jt]s$/;
const SUBPATH = /(['"])@zukhruf\/eslint\/nx\1/;
const OLD_KEY = /(['"`])manifest\/provenance-repository\1/g;
const NEW_KEY = 'manifest/require-repository-directory';

interface Manifest {
  repository?: unknown;
}

/**
 * manifest/recommended of @zukhruf/eslint/nx checks `repository` with
 * eslint-plugin-package-json: `require-repository`, `valid-repository` and `valid-repository-directory`. Its own rule
 * `manifest/provenance-repository` keeps only the case those miss, a missing
 * `directory` below the workspace root, as
 * `manifest/require-repository-directory`. In each eslint.config of the repo
 * the old key becomes the new one. In a repo whose eslint.config imports
 * `@zukhruf/eslint/nx`, a `repository` that is a URL string, which `valid-repository` reads as bad npm
 * shorthand, becomes `{ type: 'git', url }`, with the manifest's folder as
 * `directory` below the root. Each change is a next step.
 */
export default async function usePackageJsonRepositoryRules(
  tree: Tree,
): Promise<{ nextSteps: string[] }> {
  const nextSteps: string[] = [];
  const importsNx: string[] = [];
  visitNotIgnoredFiles(tree, '', (path) => {
    if (!ESLINT_CONFIG.test(posix.basename(path))) return;
    const before = tree.read(path, 'utf8');
    if (before === null) return;
    if (SUBPATH.test(before)) importsNx.push(path);
    const after = before.replaceAll(
      OLD_KEY,
      (_, quote: string) => `${quote}${NEW_KEY}${quote}`,
    );
    if (after === before) return;
    tree.write(path, after);
    nextSteps.push(
      `${name}: ${path} "manifest/provenance-repository" -> "${NEW_KEY}"`,
    );
  });
  if (importsNx.length > 0) writeRepositoryObjects(tree, nextSteps);
  await formatFiles(tree);
  return { nextSteps };
}

function writeRepositoryObjects(tree: Tree, nextSteps: string[]): void {
  visitNotIgnoredFiles(tree, '', (path) => {
    if (posix.basename(path) !== 'package.json') return;
    updateJsonIfChanged(
      tree,
      path,
      readJson<Manifest>(tree, path),
      (manifest) => {
        const { repository } = manifest;
        if (typeof repository === 'string' && repository.includes('://')) {
          const folder = posix.dirname(path);
          manifest.repository = {
            type: 'git',
            url: repository,
            ...(folder === '.' ? {} : { directory: folder }),
          };
          nextSteps.push(
            `${name}: ${path} repository ${JSON.stringify(repository)} -> ${JSON.stringify(manifest.repository)}`,
          );
        }
      },
    );
  });
}
