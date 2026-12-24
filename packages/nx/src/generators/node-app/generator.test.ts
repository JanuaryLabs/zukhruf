import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  readKeys,
  readManifest,
  readNxJson,
} from '../../testing/generated-json.ts';
import {
  generatorTree,
  rootPackageNames,
} from '../../testing/generator-tree.ts';
import { lintManifests } from '../../testing/lint-manifests.ts';
import { lintNodeEnv } from '../../testing/lint-node-env.ts';
import { appPackageVersions, nxVersion } from '../versions.ts';
import nodeAppGenerator from './generator.ts';

test('a VS Code launch configuration that is there stays', async () => {
  const tree = generatorTree();
  const launchJson = '{ "configurations": [] }\n';
  tree.write('.vscode/launch.json', launchJson);

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  assert.equal(tree.read('.vscode/launch.json', 'utf-8'), launchJson);
});

test('a root package name with no scope stops the generator', async () => {
  const tree = generatorTree('acme');

  await assert.rejects(
    nodeAppGenerator(tree, { directory: 'apps/backend' }),
    /"acme" has no scope/,
  );
});

test('the root gets the build tools at their versions, one Nx version and no swc', async () => {
  const tree = generatorTree();

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  const { devDependencies, allowScripts } = readManifest(tree, 'package.json');
  assert.equal(devDependencies.esbuild, appPackageVersions.esbuild);
  assert.equal(
    devDependencies['@sdk-it/cli'],
    appPackageVersions['@sdk-it/cli'],
  );
  assert.equal(allowScripts.esbuild, true);
  const names = rootPackageNames(tree);
  assert.deepEqual(
    names.filter(
      (name) =>
        (name === 'nx' || name.startsWith('@nx/')) &&
        devDependencies[name] !== nxVersion,
    ),
    [],
  );
  assert.deepEqual(
    names.filter((name) => name.startsWith('@swc/')),
    [],
  );
  assert.equal(devDependencies['@nx/node'], nxVersion);
});

test('a root package that was there keeps its version', async () => {
  const tree = generatorTree();
  tree.write(
    'package.json',
    JSON.stringify({
      name: '@acme/source',
      devDependencies: { esbuild: '0.27.0' },
      allowScripts: { esbuild: false },
    }),
  );

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  const { devDependencies, allowScripts } = readManifest(tree, 'package.json');
  assert.equal(devDependencies.esbuild, '0.27.0');
  assert.equal(allowScripts.esbuild, false);
});

test('the root pins the hono of the backend, so npm installs one copy of its types (#7272)', async () => {
  const tree = generatorTree();

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  const backend = readManifest(tree, 'apps/backend/package.json');
  assert.equal(
    readManifest(tree, 'package.json').devDependencies.hono,
    backend.dependencies.hono,
  );
});

test('a root that pins hono keeps its version', async () => {
  const tree = generatorTree();
  tree.write(
    'package.json',
    JSON.stringify({
      name: '@acme/source',
      devDependencies: { hono: '4.13.0' },
    }),
  );

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  assert.equal(
    readManifest(tree, 'package.json').devDependencies.hono,
    '4.13.0',
  );
});

test('a repo with only a backend installs no React, Vite, Vitest or Tailwind', async () => {
  const tree = generatorTree();

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  assert.deepEqual(
    rootPackageNames(tree).filter((name) =>
      /react|vite|tailwind|testing-library|happy-dom|@juristr/.test(name),
    ),
    [],
  );
  const nxJson = readNxJson(tree);
  assert.doesNotMatch(JSON.stringify(nxJson), /tailwind|@nx\/react|vitest/);
  assert.deepEqual(readKeys(tree, '.prettierrc').plugins, [
    '@trivago/prettier-plugin-sort-imports',
  ]);
});

test('a .dockerignore that is there stays', async () => {
  const tree = generatorTree();
  tree.write('.dockerignore', 'custom\n');

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  assert.equal(tree.read('.dockerignore', 'utf-8'), 'custom\n');
});

test('what node-app writes lints clean under @zukhruf/eslint', async () => {
  const tree = generatorTree();

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  assert.deepEqual(await lintManifests(tree), []);
});

test('the code that node-app writes reads no NODE_ENV', async () => {
  const tree = generatorTree();

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  assert.deepEqual(await lintNodeEnv(tree), []);
});
