import assert from 'node:assert/strict';
import { test } from 'node:test';

import { type NxJsonConfiguration, readJson } from '@nx/devkit';

import {
  readManifest,
  readNxJson,
} from '../../../../testing/generated-json.ts';
import {
  generatorTree,
  rootPackageNames,
} from '../../../../testing/generator-tree.ts';
import { lintManifests } from '../../../../testing/lint-manifests.ts';
import nodeAppGenerator from '../../generator.ts';

test('the build only builds the workspace packages, and takes no sync generator from nx.json', async () => {
  const tree = generatorTree();

  await nodeAppGenerator(tree, { directory: 'apps/backend', bundler: 'none' });

  const { targets } = readManifest(tree, 'apps/backend/package.json').nx;
  assert.deepEqual(targets.build, {
    executor: 'nx:noop',
    dependsOn: ['^build'],
    inputs: ['production', '^production'],
    syncGenerators: [],
  });
  assert.equal(targets['prune-lockfile'], undefined);
  assert.equal(targets['copy-workspace-modules'], undefined);
  assert.equal(targets.prune, undefined);
  assert.deepEqual(await lintManifests(tree), []);
});

test('the workspace gets no esbuild and no second TypeScript plugin', async () => {
  const tree = generatorTree();

  await nodeAppGenerator(tree, { directory: 'apps/backend', bundler: 'none' });

  assert.deepEqual(
    rootPackageNames(tree).filter((name) => name.includes('esbuild')),
    [],
  );
  assert.equal(
    readManifest(tree, 'package.json').allowScripts.esbuild,
    undefined,
  );
  assert.equal(
    readNxJson(tree).targetDefaults['@nx/esbuild:esbuild'],
    undefined,
  );
  const { plugins = [] } = readJson<NxJsonConfiguration>(tree, 'nx.json');
  const names = plugins.map((entry) =>
    typeof entry === 'string' ? entry : entry.plugin,
  );
  assert.deepEqual(
    names.filter((name) => name === '@nx/js/typescript'),
    ['@nx/js/typescript'],
  );
  assert.ok(names.includes('@nx/js/node'));
});

test('beside a bundled app, the nx.json and the root packages of that app stay', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  const { plugins, targetDefaults } = readNxJson(tree);
  const names = rootPackageNames(tree);

  await nodeAppGenerator(tree, { directory: 'apps/worker', bundler: 'none' });

  assert.deepEqual(readNxJson(tree).plugins, plugins);
  assert.deepEqual(readNxJson(tree).targetDefaults, targetDefaults);
  assert.deepEqual(rootPackageNames(tree), names);
});
