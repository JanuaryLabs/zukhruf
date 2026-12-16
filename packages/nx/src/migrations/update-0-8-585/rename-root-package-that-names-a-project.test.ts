import assert from 'node:assert/strict';

import { readJson, writeJson } from '@nx/devkit';

import { test } from '@zukhruf/parameterized-test';

import { generatorTree } from '../../testing/generator-tree.ts';
import { captureLogs } from '../../testing/logger.ts';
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

  await captureLogs(() => renameRootPackageThatNamesAProject(tree));

  assert.equal(readJson(tree, 'package.json').name, '@elt/source');
  assert.deepEqual(readJson(tree, 'package-lock.json'), lock('@elt/source'));
  assert.equal(readJson(tree, 'packages/elt/project.json').name, 'elt');
});

test('a scoped root package named as a workspace package is renamed @<scope>/source', async () => {
  const tree = generatorTree('@s/n');
  writeJson(tree, 'package.json', {
    ...readJson(tree, 'package.json'),
    workspaces: ['packages/*'],
  });
  writeJson(tree, 'package-lock.json', lock('@s/n'));
  writeJson(tree, 'packages/n/package.json', { name: '@s/n' });

  await captureLogs(() => renameRootPackageThatNamesAProject(tree));

  assert.equal(readJson(tree, 'package.json').name, '@s/source');
  assert.deepEqual(readJson(tree, 'package-lock.json'), lock('@s/source'));
});

test('a root package whose name no project has stays as it is', async () => {
  const tree = generatorTree('elt');
  writeJson(tree, 'package-lock.json', lock('elt'));
  writeJson(tree, 'packages/core/project.json', { name: 'core' });
  const before = tree.read('package.json', 'utf8');

  await captureLogs(() => renameRootPackageThatNamesAProject(tree));

  assert.equal(tree.read('package.json', 'utf8'), before);
  assert.deepEqual(readJson(tree, 'package-lock.json'), lock('elt'));
});

test('a package.json that no workspaces glob matches and no project.json sits beside is no project', async () => {
  const tree = generatorTree('elt');
  writeJson(tree, 'tools/elt/package.json', { name: 'elt' });

  await captureLogs(() => renameRootPackageThatNamesAProject(tree));

  assert.equal(readJson(tree, 'package.json').name, 'elt');
});

test('a clash in a workspace with no package-lock.json renames package.json and writes no lockfile', async () => {
  const tree = generatorTree('elt');
  writeJson(tree, 'packages/elt/project.json', { name: 'elt' });

  await captureLogs(() => renameRootPackageThatNamesAProject(tree));

  assert.equal(readJson(tree, 'package.json').name, '@elt/source');
  assert.equal(tree.exists('package-lock.json'), false);
});

test('a root package whose new name is taken too stays and is logged', async () => {
  const tree = generatorTree('elt');
  writeJson(tree, 'packages/elt/project.json', { name: 'elt' });
  writeJson(tree, 'packages/source/project.json', { name: '@elt/source' });

  const logs = await captureLogs(() =>
    renameRootPackageThatNamesAProject(tree),
  );

  assert.equal(readJson(tree, 'package.json').name, 'elt');
  assert.equal(logs.warn.length, 1);
  assert.match(String(logs.warn[0]?.[0]), /@elt\/source is taken too/);
});
