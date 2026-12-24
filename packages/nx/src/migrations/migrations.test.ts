import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { test } from 'node:test';

import { readJsonFile } from '@nx/devkit';
import { gte, rcompare } from 'semver';

const packageRoot = resolve(import.meta.dirname, '..', '..');

interface Manifest {
  'nx-migrations'?: { migrations: string; packageGroup: string[] };
  files?: string[];
}

interface PackageJsonUpdate {
  version: string;
}

interface Migrations {
  generators: Record<string, { version: string; implementation: string }>;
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

test('each migration points at a module that exports a generator', async () => {
  const { generators } = readJsonFile<Migrations>(
    join(packageRoot, 'migrations.json'),
  );

  assert.ok(Object.keys(generators).length > 0);
  const broken: string[] = [];
  for (const [name, migration] of Object.entries(generators)) {
    if (!/^\d+\.\d+\.\d+$/.test(migration.version)) {
      broken.push(`${name}: the version ${migration.version}`);
    }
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

// nx migrate writes packageJsonUpdates in the root package.json only (nx
// 24.0.6 migrate.js updatePackageJson), so move-peers-in-project-manifests
// moves the same packages in each project's package.json (#5296). Nx runs a
// migration only above the installed version, so a repo gets a new entry in
// its apps only when the migration runs at or after that entry.
test("move-peers-in-project-manifests runs at or after the newest packageJsonUpdates entry, so a package that a release moves in the root moves in each project's package.json too", () => {
  const { generators, packageJsonUpdates } = readJsonFile<Migrations>(
    join(packageRoot, 'migrations.json'),
  );
  const migration = generators['move-peers-in-project-manifests'];
  const [newest] = Object.values(packageJsonUpdates ?? {})
    .map(({ version }) => version)
    .toSorted(rcompare);
  assert.ok(migration, 'migrations.json has move-peers-in-project-manifests');
  if (newest === undefined) {
    throw new Error('migrations.json has no packageJsonUpdates entry');
  }
  assert.ok(
    gte(migration.version, newest),
    `move-peers-in-project-manifests runs at ${migration.version}, before the packageJsonUpdates of ${newest}: move it to the release of that entry`,
  );
});
