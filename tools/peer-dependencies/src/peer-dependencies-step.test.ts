import assert from 'node:assert/strict';
import { readFile, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { z } from 'zod';

import { TemporaryFiles } from '@zukhruf/fs';
import { preCommit } from '@zukhruf/git-hooks/testing';
import { Command, ExitError } from '@zukhruf/process';

import { PeerDependencies } from './peer-dependencies-step.ts';

const repo = fileURLToPath(new URL('../../../', import.meta.url));

// The files that check.ts reads and runs, as this repo has them, so the
// staged workspace passes the check until a test moves a peer out of range.
const checked = [
  'package.json',
  'packages/eslint/package.json',
  'packages/nx/package.json',
  'packages/nx/migrations.json',
  'packages/nx/src/generators/versions.ts',
  'packages/nx/src/generators/add-keys.ts',
  'packages/nx/src/generators/init/root-package-json.ts',
  'tools/peer-dependencies/project.json',
  'tools/peer-dependencies/src/check.ts',
];

// A workspace whose lockfile and installed lockfile name no package, so the
// snapshot uses its node_modules as it is. That node_modules links the two
// packages that check.ts imports to this repo's install.
async function workspace() {
  const files = Object.fromEntries(
    await Promise.all(
      checked.map(
        async (path) =>
          [path, await readFile(join(repo, path), 'utf8')] as const,
      ),
    ),
  );
  const noPackages = JSON.stringify({
    name: 'peers',
    lockfileVersion: 3,
    requires: true,
    packages: {},
  });
  const folder = await new TemporaryFiles().directory('peer-dependencies-', {
    files: {
      ...files,
      '.gitignore': 'node_modules\n',
      'package-lock.json': noPackages,
      'node_modules/.package-lock.json': noPackages,
    },
  });
  for (const name of ['@nx', 'semver'])
    await symlink(
      join(repo, 'node_modules', name),
      join(folder.path, 'node_modules', name),
    );
  await git(folder.path, 'init', '--quiet');
  return folder;
}

async function git(root: string, ...args: string[]) {
  const ran = await new Command('git', args, {
    env: process.env,
    clock: globalThis,
    cwd: root,
  }).run();
  if (ran.exitCode !== 0) throw new ExitError(`git ${args.join(' ')}`, ran);
}

const stage = (root: string, ...paths: string[]) =>
  git(root, 'add', '--', ...paths);

const MANIFEST = z.looseObject({
  peerDependencies: z.record(z.string(), z.string()),
});

// @zukhruf/eslint with a range of typescript-eslint that the newest
// packageJsonUpdates entry of migrations.json does not reach.
async function narrowTypescriptEslint(root: string) {
  const path = join(root, 'packages/eslint/package.json');
  const manifest = MANIFEST.parse(JSON.parse(await readFile(path, 'utf8')));
  manifest.peerDependencies['typescript-eslint'] = '^999.0.0';
  await writeFile(path, JSON.stringify(manifest, null, 2));
}

const MIGRATIONS = z.looseObject({
  packageJsonUpdates: z.record(z.string(), z.unknown()),
});

// Appends entries with no version, which the release numbers, to the
// packageJsonUpdates of migrations.json, in this order.
async function addUnnumberedUpdates(
  root: string,
  updates: Readonly<Record<string, object>>,
) {
  const path = join(root, 'packages/nx/migrations.json');
  const migrations = MIGRATIONS.parse(JSON.parse(await readFile(path, 'utf8')));
  Object.assign(migrations.packageJsonUpdates, updates);
  await writeFile(path, JSON.stringify(migrations, null, 2));
}

const moves = (version: string) => ({
  packages: {
    'typescript-eslint': { version, alwaysAddToPackageJson: false },
  },
});

test('the peer-dependencies step skips a commit that stages no file that the check reads', async () => {
  // Arrange
  await using folder = await workspace();
  await stage(folder.path, '.');
  await git(
    folder.path,
    '-c',
    'user.name=peers',
    '-c',
    'user.email=peers@localhost',
    'commit',
    '--quiet',
    '--no-verify',
    '-m',
    'The checked files.',
  );
  await writeFile(join(folder.path, 'notes.txt'), 'Not an input.');
  await stage(folder.path, 'notes.txt');

  // Act
  const [outcome] = await preCommit(
    { root: folder.path, environment: process.env },
    [new PeerDependencies()],
  );
  assert.ok(outcome);

  // Assert
  assert.equal(outcome.kind, 'skip');
});

test('the peer-dependencies step passes a commit whose staged peers are in the range that nx migrate moves them to', async () => {
  // Arrange
  await using folder = await workspace();
  await stage(folder.path, '.');

  // Act
  const [outcome] = await preCommit(
    { root: folder.path, environment: process.env },
    [new PeerDependencies()],
  );
  assert.ok(outcome);

  // Assert
  assert.equal(outcome.kind, 'pass');
});

test('the peer-dependencies step fails a commit that stages a peer range that nx migrate does not reach, and names the peer', async () => {
  // Arrange
  await using folder = await workspace();
  await narrowTypescriptEslint(folder.path);
  await stage(folder.path, '.');

  // Act
  const [outcome] = await preCommit(
    { root: folder.path, environment: process.env },
    [new PeerDependencies()],
  );
  assert.ok(outcome);

  // Assert
  assert.equal(outcome.kind, 'fail');
  assert.match(
    outcome.message,
    /typescript-eslint \^999\.0\.0 of @zukhruf\/eslint/,
  );
});

test('the peer-dependencies step fails a commit that gives @zukhruf/eslint a required peer that init does not write, and names the peer', async () => {
  // Arrange
  await using folder = await workspace();
  const path = join(folder.path, 'packages/eslint/package.json');
  const manifest = MANIFEST.parse(JSON.parse(await readFile(path, 'utf8')));
  manifest.peerDependencies['eslint-plugin-new'] = '^1.0.0';
  await writeFile(path, JSON.stringify(manifest, null, 2));
  await stage(folder.path, '.');

  // Act
  const [outcome] = await preCommit(
    { root: folder.path, environment: process.env },
    [new PeerDependencies()],
  );
  assert.ok(outcome);

  // Assert
  assert.equal(outcome.kind, 'fail');
  assert.match(outcome.message, /eslint-plugin-new/);
});

test('the peer-dependencies step checks the staged manifest, not the working copy', async () => {
  // Arrange
  await using folder = await workspace();
  const path = join(folder.path, 'packages/eslint/package.json');
  const inRange = await readFile(path, 'utf8');
  await narrowTypescriptEslint(folder.path);
  await stage(folder.path, '.');
  await writeFile(path, inRange);

  // Act
  const [outcome] = await preCommit(
    { root: folder.path, environment: process.env },
    [new PeerDependencies()],
  );
  assert.ok(outcome);

  // Assert
  assert.equal(outcome.kind, 'fail');
});

test('an update with no version is newer than each numbered one, and a later one than an earlier one', async () => {
  // Arrange
  await using folder = await workspace();
  await narrowTypescriptEslint(folder.path);
  await addUnnumberedUpdates(folder.path, {
    'typescript-eslint-998': moves('998.0.0'),
    'typescript-eslint-999': moves('999.0.0'),
  });
  await stage(folder.path, '.');

  // Act
  const [outcome] = await preCommit(
    { root: folder.path, environment: process.env },
    [new PeerDependencies()],
  );
  assert.ok(outcome);

  // Assert
  assert.equal(outcome.kind, 'pass');
});

test('the peer-dependencies step names an update with no version by its key', async () => {
  // Arrange
  await using folder = await workspace();
  await narrowTypescriptEslint(folder.path);
  await addUnnumberedUpdates(folder.path, {
    'typescript-eslint-999': moves('999.0.0'),
    'typescript-eslint-998': moves('998.0.0'),
  });
  await stage(folder.path, '.');

  // Act
  const [outcome] = await preCommit(
    { root: folder.path, environment: process.env },
    [new PeerDependencies()],
  );
  assert.ok(outcome);

  // Assert
  assert.equal(outcome.kind, 'fail');
  assert.match(outcome.message, /typescript-eslint-998 moves it to 998\.0\.0/);
});
