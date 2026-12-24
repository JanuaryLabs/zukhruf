import { readFileSync } from 'node:fs';

import {
  type Tree,
  formatFiles,
  getProjects,
  joinPathFragments,
  parseJson,
  readJson,
} from '@nx/devkit';

import { raiseDeclaredPins } from '../workspace.ts';

interface Manifest {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

type Section = keyof Manifest;

const sections: readonly Section[] = ['dependencies', 'devDependencies'];

/** The packages that each `packageJsonUpdates` entry of this package moves, with their versions. */
function packageJsonUpdates(): Record<string, string>[] {
  const migrations = parseJson<{
    packageJsonUpdates: Record<
      string,
      { packages: Record<string, { version: string }> }
    >;
  }>(
    readFileSync(new URL('../../../migrations.json', import.meta.url), 'utf-8'),
  );
  return Object.values(migrations.packageJsonUpdates).map(({ packages }) =>
    Object.fromEntries(
      Object.entries(packages).map(([name, { version }]) => [name, version]),
    ),
  );
}

/**
 * #5296: `nx migrate` writes `packageJsonUpdates` in the root package.json
 * only (nx 24.0.6 migrate.js updatePackageJson), but the generators pin a peer
 * such as react in each app's own package.json too, so npm installs a second
 * copy for the app. A project's package.json gets an entry's version of a
 * package it declares only when the root package.json declares that package at
 * that version, so the project and the root install one copy.
 *
 * #5689: Nx calls a migration with the tree alone (nx 24.0.6
 * execute-migration.js runNxMigration, `fn(host, {})`) and records no starting
 * version in migrations.json (migrate.js `{ ...migration, package, name }`), so
 * the migration cannot read the window nx migrate ran. The root shows it: nx
 * migrate writes an entry's version in the root only for a package the root
 * declares and an entry no older than the installed @zukhruf/nx (migrate.js
 * filterPackageJsonUpdates, shouldApplyPackageUpdate), so an entry older than
 * the repo leaves the root on its own version and moves no project.
 */
export default async function movePeersInProjectManifests(
  tree: Tree,
): Promise<{ nextSteps: string[] }> {
  const root = readJson<Manifest>(tree, 'package.json');
  // An entry keeps only the versions the root declares, so each package has
  // one version across the entries.
  const pins = Object.fromEntries(
    packageJsonUpdates().flatMap((update) =>
      Object.entries(writtenInRoot(root, update)),
    ),
  );
  const moves = [...getProjects(tree).values()].flatMap(
    ({ root: projectRoot }) => {
      const path = joinPathFragments(projectRoot, 'package.json');
      if (!tree.exists(path)) return [];
      return raiseDeclaredPins(tree, path, pins);
    },
  );
  await formatFiles(tree);
  // nx migrate reinstalls after a migration only when the root package.json
  // changed (nx 24.0.6 execute-migration.js installDepsIfChanged,
  // readPackageJsonDeps), so node_modules lags each project this moved.
  return {
    nextSteps:
      moves.length > 0
        ? [
            ...moves.map(
              (move) => `move-peers-in-project-manifests: ${move} (#5296)`,
            ),
            'move-peers-in-project-manifests: run npm install; nx migrate reinstalls only when the root package.json changes (#5689)',
          ]
        : [],
  };
}

/** The packages of `update` that the root package.json declares at the entry's version, in either section. */
function writtenInRoot(
  root: Manifest,
  update: Record<string, string>,
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(update).filter(([name, version]) =>
      sections.some((section) => root[section]?.[name] === version),
    ),
  );
}
