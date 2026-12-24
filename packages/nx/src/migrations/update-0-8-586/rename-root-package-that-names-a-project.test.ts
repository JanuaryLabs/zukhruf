import assert from 'node:assert/strict';

import { writeJson } from '@nx/devkit';

import { test } from '@zukhruf/parameterized-test';

import { readKeys, readManifest } from '../../testing/generated-json.ts';
import { generatorTree } from '../../testing/generator-tree.ts';
import renameRootPackageThatNamesAProject from './rename-root-package-that-names-a-project.ts';

const lock = (name: string) => ({
  name,
  version: '0.0.0',
  lockfileVersion: 3,
  requires: true,
  packages: {
    '': { name, version: '0.0.0', workspaces: ['packages/*'] },
    'node_modules/typescript': { version: '6.0.0' },
  },
});

test('a root package named as a project.json project is renamed @<name>/source in package.json and package-lock.json', async () => {
  const tree = generatorTree('elt');
  writeJson(tree, 'package-lock.json', lock('elt'));
  writeJson(tree, 'packages/elt/project.json', { name: 'elt' });

  renameRootPackageThatNamesAProject(tree);

  assert.equal(readManifest(tree, 'package.json').name, '@elt/source');
  assert.deepEqual(readKeys(tree, 'package-lock.json'), lock('@elt/source'));
  assert.equal(readKeys(tree, 'packages/elt/project.json').name, 'elt');
});

test('a scoped root package named as a workspace package is renamed @<scope>/source', async () => {
  const tree = generatorTree('@s/n');
  writeJson(tree, 'package.json', {
    ...readManifest(tree, 'package.json'),
    workspaces: ['packages/*'],
  });
  writeJson(tree, 'package-lock.json', lock('@s/n'));
  writeJson(tree, 'packages/n/package.json', { name: '@s/n' });

  renameRootPackageThatNamesAProject(tree);

  assert.equal(readManifest(tree, 'package.json').name, '@s/source');
  assert.deepEqual(readKeys(tree, 'package-lock.json'), lock('@s/source'));
});

test('a root package whose name no project has stays as it is', async () => {
  const tree = generatorTree('elt');
  writeJson(tree, 'package-lock.json', lock('elt'));
  writeJson(tree, 'packages/core/project.json', { name: 'core' });
  const before = tree.read('package.json', 'utf8');

  renameRootPackageThatNamesAProject(tree);

  assert.equal(tree.read('package.json', 'utf8'), before);
  assert.deepEqual(readKeys(tree, 'package-lock.json'), lock('elt'));
});

test('a package.json that no workspaces glob matches and no project.json sits beside is no project', async () => {
  const tree = generatorTree('elt');
  writeJson(tree, 'tools/elt/package.json', { name: 'elt' });

  renameRootPackageThatNamesAProject(tree);

  assert.equal(readManifest(tree, 'package.json').name, 'elt');
});

test('a clash in a workspace with no package-lock.json renames package.json and writes no lockfile', async () => {
  const tree = generatorTree('elt');
  writeJson(tree, 'packages/elt/project.json', { name: 'elt' });

  renameRootPackageThatNamesAProject(tree);

  assert.equal(readManifest(tree, 'package.json').name, '@elt/source');
  assert.equal(tree.exists('package-lock.json'), false);
});

test('a root package whose new name is taken too stays and is named in a next step', async () => {
  const tree = generatorTree('elt');
  writeJson(tree, 'packages/elt/project.json', { name: 'elt' });
  writeJson(tree, 'packages/source/project.json', { name: '@elt/source' });

  const { nextSteps } = renameRootPackageThatNamesAProject(tree);

  assert.equal(readManifest(tree, 'package.json').name, 'elt');
  assert.equal(nextSteps.length, 1);
  assert.match(nextSteps[0] ?? '', /@elt\/source is taken too/);
});
