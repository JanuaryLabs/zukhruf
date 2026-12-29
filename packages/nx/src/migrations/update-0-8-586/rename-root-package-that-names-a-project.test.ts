import assert from 'node:assert/strict';
import { test } from 'node:test';

import { writeJson } from '@nx/devkit';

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

test('a root package named as a project.json project is renamed @<name>/source in package.json and package-lock.json', () => {
  const tree = generatorTree('elt');
  writeJson(tree, 'package-lock.json', lock('elt'));
  writeJson(tree, 'packages/elt/project.json', { name: 'elt' });

  renameRootPackageThatNamesAProject(tree);

  assert.equal(readManifest(tree, 'package.json').name, '@elt/source');
  assert.deepEqual(readKeys(tree, 'package-lock.json'), lock('@elt/source'));
  assert.equal(readKeys(tree, 'packages/elt/project.json').name, 'elt');
});

test('a root package whose new name is taken too stays and is named in a next step', () => {
  const tree = generatorTree('elt');
  writeJson(tree, 'packages/elt/project.json', { name: 'elt' });
  writeJson(tree, 'packages/source/project.json', { name: '@elt/source' });

  const { nextSteps } = renameRootPackageThatNamesAProject(tree);

  assert.equal(readManifest(tree, 'package.json').name, 'elt');
  assert.equal(nextSteps.length, 1);
  assert.match(nextSteps[0] ?? '', /@elt\/source is taken too/);
});
