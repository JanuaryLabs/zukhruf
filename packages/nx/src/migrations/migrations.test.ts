import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { test } from 'node:test';

import { readJsonFile } from '@nx/devkit';

const packageRoot = resolve(import.meta.dirname, '..', '..');

interface Manifest {
  'nx-migrations'?: { migrations: string; packageGroup: string[] };
  files?: string[];
}

// The release writes the version of an entry that has none (#9986).
interface PackageJsonUpdate {
  version?: string;
}

interface Migrations {
  generators: Record<string, { version?: string; implementation: string }>;
  // Nx reads a migrations.json with no packageJsonUpdates as one with none
  // (nx migrate.js getPackageJsonUpdatesFromMigrationConfig).
  packageJsonUpdates?: Record<string, PackageJsonUpdate>;
}

// tools/readme-table checks packageGroup against the packages that are not
// private, in the pre-commit hook and in CI, from the staged manifests.
test('@zukhruf/nx ships the migrations.json that nx-migrations names', () => {
  const manifest = readJsonFile<Manifest>(join(packageRoot, 'package.json'));

  assert.equal(manifest['nx-migrations']?.migrations, './migrations.json');
  assert.ok(manifest.files?.includes('migrations.json'));
});

const malformedVersions = ({ generators }: Migrations): string[] =>
  Object.entries(generators).flatMap(([name, { version }]) =>
    version === undefined || /^\d+\.\d+\.\d+$/.test(version)
      ? []
      : [`${name}: the version ${version}`],
  );

test('the version of a migration is x.y.z, or absent until the release writes it', () => {
  const real = readJsonFile<Migrations>(join(packageRoot, 'migrations.json'));
  const implementation = './dist/a.js';

  assert.deepEqual(malformedVersions(real), []);
  assert.deepEqual(
    malformedVersions({
      generators: {
        absent: { implementation },
        exact: { implementation, version: '0.8.854' },
        word: { implementation, version: 'next' },
      },
    }),
    ['word: the version next'],
  );
});

test('each migration points at a module that exports a generator', async () => {
  const { generators } = readJsonFile<Migrations>(
    join(packageRoot, 'migrations.json'),
  );

  assert.ok(Object.keys(generators).length > 0);
  const broken: string[] = [];
  for (const [name, migration] of Object.entries(generators)) {
    const source = migration.implementation
      .replace(/^\.\/dist\//, './src/')
      .replace(/\.js$/, '.ts');
    const module: unknown = await import(join(packageRoot, source));
    if (
      typeof module !== 'object' ||
      module === null ||
      !('default' in module) ||
      typeof module.default !== 'function'
    ) {
      broken.push(`${name}: ${source} exports no generator`);
    }
  }
  assert.deepEqual(broken, []);
});

// tools/peer-dependencies checks that packageJsonUpdates move each
// third-party peer of a published package into its range (#7186).

const movePeers =
  './dist/migrations/update-0-8-70/move-peers-in-project-manifests.js';

// nx migrate writes packageJsonUpdates in the root package.json only (nx
// 24.0.6 migrate.js updatePackageJson), so move-peers-in-project-manifests
// moves the same packages in each project's package.json (#5296). Nx runs a
// migration only above the installed version, so each new entry needs its own
// run of it, and two entries of one commit get one version from the release.
function updatesWithNoPair({
  generators,
  packageJsonUpdates = {},
}: Migrations): string[] {
  return Object.entries(packageJsonUpdates)
    .filter(([, { version }]) => version === undefined)
    .map(([name]) => name)
    .filter((name) => {
      const pair = generators[`${name}-in-project-manifests`];
      return pair?.implementation !== movePeers || pair.version !== undefined;
    });
}

test("each packageJsonUpdates entry with no version, X, has a migration X-in-project-manifests with no version that runs move-peers-in-project-manifests, so a package that a release moves in the root moves in each project's package.json too", () => {
  const migrations = readJsonFile<Migrations>(
    join(packageRoot, 'migrations.json'),
  );

  assert.deepEqual(updatesWithNoPair(migrations), []);
});

test('an update with no version fails without its migration, with a numbered one and with one that runs another module', () => {
  const found = updatesWithNoPair({
    generators: {
      'paired-in-project-manifests': { implementation: movePeers },
      'numbered-in-project-manifests': {
        implementation: movePeers,
        version: '0.8.854',
      },
      'other-in-project-manifests': { implementation: './dist/other.js' },
    },
    packageJsonUpdates: {
      '0.8.818': { version: '0.8.818' },
      paired: {},
      alone: {},
      numbered: {},
      other: {},
    },
  });

  assert.deepEqual(found, ['alone', 'numbered', 'other']);
});
