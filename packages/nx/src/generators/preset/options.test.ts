import '../../testing/temporary-workspace-root.ts';

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { readJson, updateJson } from '@nx/devkit';

import { generatorTree } from '../../testing/generator-tree.ts';
import presetGenerator from './generator.ts';

test('the preset passes the license, the holder and the push switch to init', async () => {
  const tree = generatorTree();
  // nx new writes "license": "MIT" whatever the repo's license is.
  updateJson(tree, 'package.json', (json) => ({ ...json, license: 'MIT' }));

  await presetGenerator(tree, {
    name: 'acme',
    license: 'Apache-2.0',
    copyrightHolder: 'Acme Ltd',
    agentsMayPush: true,
  });

  assert.equal(readJson(tree, 'package.json').license, 'Apache-2.0');
  assert.match(
    tree.read('LICENSE', 'utf-8') ?? '',
    new RegExp(`\\n {3}Copyright ${new Date().getUTCFullYear()} Acme Ltd\\n`),
  );
  assert.deepEqual(readJson(tree, '.claude/settings.json'), {
    env: { SHARED_CHECKOUT: '1' },
    permissions: { allow: ['Bash(git commit:*)', 'Bash(git push:*)'] },
  });
});

test('the preset with no push switch writes no .claude/settings.json', async () => {
  const tree = generatorTree();

  await presetGenerator(tree, {
    name: 'acme',
    license: 'MIT',
    copyrightHolder: 'Acme Ltd',
  });

  assert.equal(tree.exists('.claude/settings.json'), false);
  assert.match(tree.read('LICENSE', 'utf-8') ?? '', /^MIT License\n/);
});
