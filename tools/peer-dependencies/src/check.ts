// Both rules read the manifests of the workspace and the pins of @zukhruf/nx.
// As tests of nx they read files outside nx's inputs, so a manifest edit left
// nx:test cached green (#7186). project.json lists each file read here as an
// input of the check target.
import { glob } from 'node:fs/promises';
import { join } from 'node:path';

import { readJson, readJsonFile, writeJson } from '@nx/devkit';
import { createTree } from '@nx/devkit/testing';
import { rcompare, satisfies } from 'semver';

import { mergeRootPackageJson } from '../../../packages/nx/src/generators/init/root-package-json.ts';
import {
  appPackageVersions,
  rootToolVersions,
} from '../../../packages/nx/src/generators/versions.ts';

interface Manifest {
  name?: string;
  private?: boolean;
  workspaces?: string[];
  devDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  peerDependenciesMeta?: Record<string, { optional?: boolean }>;
}

interface PackageJsonUpdate {
  version?: string;
  packages: Record<
    string,
    { version: string; alwaysAddToPackageJson?: boolean }
  >;
}

interface Migrations {
  // Nx reads a migrations.json with no packageJsonUpdates as one with none
  // (nx migrate.js getPackageJsonUpdatesFromMigrationConfig).
  packageJsonUpdates?: Record<string, PackageJsonUpdate>;
}

const workspace = process.cwd();

// Nx tags each package that is not private npm:public, and nx release
// publishes that group at one version (nx.json release.projects). The root
// workspaces name the folders of the packages.
async function publishedManifests(
  root: Manifest,
): Promise<(Manifest & { name: string })[]> {
  const paths = await Array.fromAsync(
    glob(
      (root.workspaces ?? []).map((folder) => `${folder}/package.json`),
      { cwd: workspace },
    ),
  );
  const manifests = paths
    .toSorted()
    .map((path) => readJsonFile<Manifest>(join(workspace, path)));
  return manifests.filter(
    (manifest): manifest is Manifest & { name: string } =>
      manifest.private !== true &&
      manifest.name?.startsWith('@zukhruf/') === true,
  );
}

// A release can narrow a peer range of a published package (#5061: unicorn
// ^79.0.0 to ^80.0.0 in @zukhruf/eslint 0.8.45), and npm then refuses a repo
// that has the old version (ERESOLVE). nx migrate moves a third-party package
// only through packageJsonUpdates: Nx applies each entry above the installed
// @zukhruf/nx, and only to a package that the repo declares when
// alwaysAddToPackageJson is false.
function peersThatMigrateDoesNotMove(
  published: readonly (Manifest & { name: string })[],
  migrations: Migrations,
): string[] {
  const pins: Record<string, string> = {
    ...rootToolVersions,
    ...appPackageVersions,
  };
  // versions.ts pins typescript and @typescript/native as npm aliases. Nx
  // resolves a version that is not semver from the registry under the
  // package's own name (migrate.js resolveVersionForCascade), so
  // packageJsonUpdates cannot write an alias.
  const aliased = Object.entries(pins)
    .filter(([, pin]) => pin.startsWith('npm:'))
    .map(([name]) => name);
  const knownAliases = ['@typescript/native', 'typescript'];
  const newAliases = aliased
    .filter((name) => !knownAliases.includes(name))
    .map(
      (name) =>
        `versions.ts pins ${name} as an npm alias, which packageJsonUpdates cannot write: decide how nx migrate moves it, then name it beside typescript in tools/peer-dependencies`,
    );
  const entries = Object.entries(migrations.packageJsonUpdates ?? {});
  // The release gives an entry with no version its number, so it is the newest.
  const unnumbered = entries
    .flatMap(([key, { version, packages }]) =>
      version === undefined ? [{ label: key, packages }] : [],
    )
    .toReversed();
  const numbered = entries
    .flatMap(([, { version, packages }]) =>
      version === undefined ? [] : [{ label: version, packages }],
    )
    .toSorted((a, b) => rcompare(a.label, b.label));
  const updates = [...unnumbered, ...numbered];

  const outOfRange: string[] = [];
  for (const manifest of published) {
    for (const [peer, range] of Object.entries(
      manifest.peerDependencies ?? {},
    )) {
      if (
        peer.startsWith('@zukhruf/') ||
        !(peer in pins) ||
        aliased.includes(peer)
      ) {
        continue;
      }
      const [newest] = updates.flatMap(({ label, packages }) => {
        const target = packages[peer]?.version;
        return target === undefined ? [] : [{ label, target }];
      });
      if (newest && satisfies(newest.target, range)) continue;
      const moved = newest
        ? `${newest.label} moves it to ${newest.target}`
        : 'no packageJsonUpdates entry';
      outOfRange.push(
        `${peer} ${range} of ${manifest.name}: ${moved} (packages/nx/migrations.json)`,
      );
    }
  }

  const addedEverywhere = updates.flatMap(({ label, packages }) =>
    Object.entries(packages)
      .filter(([, update]) => update.alwaysAddToPackageJson !== false)
      .map(
        ([name]) =>
          `packageJsonUpdates ${label} ${name}: alwaysAddToPackageJson is not false, so nx migrate adds it to a repo that does not declare it (packages/nx/migrations.json)`,
      ),
  );

  return [...newAliases, ...outOfRange, ...addedEverywhere];
}

// npm installs a required peer by itself, but not with legacy-peer-deps=true,
// and @zukhruf/eslint does not load without one, so init writes each (#9763).
// The zukhruf root installs @zukhruf/eslint beside its peers, and npm checks
// each peer range there, so the root version of a peer is one npm accepts.
function eslintPeersThatInitWritesWrong(
  eslint: Manifest,
  root: Manifest,
): string[] {
  const tree = createTree();
  writeJson(tree, 'package.json', {});
  mergeRootPackageJson(tree);
  const written =
    readJson<Manifest>(tree, 'package.json').devDependencies ?? {};
  const installed = root.devDependencies ?? {};

  const names = Object.keys(eslint.peerDependencies ?? {});
  const missing = names.filter(
    (name) =>
      !(name in written) &&
      eslint.peerDependenciesMeta?.[name]?.optional !== true,
  );
  const peers = names.flatMap((name) => {
    const version = written[name];
    return version === undefined ? [] : [{ name, version }];
  });
  // A check that compares no peer passes for any root package.json.
  if (!peers.some(({ name }) => name === 'typescript-eslint')) {
    return [
      `init writes no typescript-eslint, a peer of @zukhruf/eslint, so this check compares the wrong peers: ${peers.map(({ name }) => name).join(', ')}`,
    ];
  }
  return [
    ...missing.map(
      (name) =>
        `${name}, a required peer of @zukhruf/eslint: init does not write it, add it to rootToolVersions (packages/nx/src/generators/versions.ts)`,
    ),
    ...peers
      .filter(({ name, version }) => version !== installed[name])
      .map(
        ({ name, version }) =>
          `${name}, a peer of @zukhruf/eslint: init writes ${version}, the zukhruf root installs ${installed[name] ?? 'none'}`,
      ),
  ];
}

const root = readJsonFile<Manifest>(join(workspace, 'package.json'));
const problems = [
  ...peersThatMigrateDoesNotMove(
    await publishedManifests(root),
    readJsonFile<Migrations>(join(workspace, 'packages/nx/migrations.json')),
  ),
  ...eslintPeersThatInitWritesWrong(
    readJsonFile<Manifest>(join(workspace, 'packages/eslint/package.json')),
    root,
  ),
];

if (problems.length > 0) {
  for (const problem of problems) console.error(problem);
  process.exitCode = 1;
}
