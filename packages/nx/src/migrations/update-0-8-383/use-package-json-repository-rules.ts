import { posix } from 'node:path';

import {
  type Tree,
  formatFiles,
  readJson,
  visitNotIgnoredFiles,
} from '@nx/devkit';

import { rootToolVersions } from '../../generators/versions.ts';
import { updateJsonIfChanged } from '../workspace.ts';

const name = 'use-package-json-repository-rules';

const ESLINT_CONFIG = /^eslint\.config\.[cm]?[jt]s$/;
const SUBPATH = /(['"])@zukhruf\/eslint\/nx\1/;
const OLD_KEY = /(['"`])manifest\/provenance-repository\1/g;
const NEW_KEY = 'manifest/require-repository-directory';
const PLUGIN = 'eslint-plugin-package-json';

interface Manifest {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  repository?: unknown;
}

/**
 * manifest/recommended of @zukhruf/eslint/nx checks `repository` with
 * eslint-plugin-package-json, its optional peer: `require-repository`,
 * `valid-repository` and `valid-repository-directory`. Its own rule
 * `manifest/provenance-repository` keeps only the case those miss, a missing
 * `directory` below the workspace root, as
 * `manifest/require-repository-directory`. In each eslint.config of the repo
 * the old key becomes the new one. In a repo whose eslint.config imports
 * `@zukhruf/eslint/nx`, each package.json that declares @zukhruf/eslint gets
 * the peer in devDependencies, at the version init installs, and a
 * `repository` that is a URL string, which `valid-repository` reads as bad npm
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
  if (importsNx.length > 0) updateManifests(tree, nextSteps);
  await formatFiles(tree);
  return { nextSteps };
}

function updateManifests(tree: Tree, nextSteps: string[]): void {
  const version = rootToolVersions[PLUGIN];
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
        const declared = {
          ...manifest.dependencies,
          ...manifest.devDependencies,
        };
        if (!('@zukhruf/eslint' in declared) || PLUGIN in declared) return;
        manifest.devDependencies = {
          ...manifest.devDependencies,
          [PLUGIN]: version,
        };
        nextSteps.push(
          `${name}: ${path} devDependencies ${PLUGIN} ${version}; run npm install`,
        );
      },
    );
  });
}
