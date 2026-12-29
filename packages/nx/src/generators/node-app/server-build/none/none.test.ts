import assert from 'node:assert/strict';
import { test } from 'node:test';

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
