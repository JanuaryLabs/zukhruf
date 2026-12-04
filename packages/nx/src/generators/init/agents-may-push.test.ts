import '../../testing/temporary-workspace-root.ts';

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { readJson, writeJson } from '@nx/devkit';

import { generatorTree } from '../../testing/generator-tree.ts';
import initGenerator from './generator.ts';

const settings = '.claude/settings.json';

test('agentsMayPush writes the push switch into a repo with no .claude/settings.json', async () => {
  const tree = generatorTree();

  await initGenerator(tree, { agentsMayPush: true });

  assert.deepEqual(readJson(tree, settings), {
    env: { SHARED_CHECKOUT: '1' },
    permissions: { allow: ['Bash(git commit:*)', 'Bash(git push:*)'] },
  });
});

test('agentsMayPush merges the push switch and keeps every other key', async () => {
  const tree = generatorTree();
  writeJson(tree, settings, {
    model: 'opus',
    env: { SHARED_CHECKOUT: '0', DEBUG: '1' },
    permissions: {
      allow: ['Bash(npm test:*)', 'Bash(git push:*)'],
      deny: ['Bash(rm:*)'],
    },
    hooks: { Stop: [] },
  });

  await initGenerator(tree, { agentsMayPush: true });

  assert.deepEqual(readJson(tree, settings), {
    model: 'opus',
    env: { SHARED_CHECKOUT: '1', DEBUG: '1' },
    permissions: {
      allow: ['Bash(npm test:*)', 'Bash(git push:*)', 'Bash(git commit:*)'],
      deny: ['Bash(rm:*)'],
    },
    hooks: { Stop: [] },
  });
});

test('a second run with agentsMayPush adds nothing twice', async () => {
  const tree = generatorTree();
  await initGenerator(tree, { agentsMayPush: true });
  const first = tree.read(settings, 'utf-8');

  await initGenerator(tree, { agentsMayPush: true });

  assert.equal(tree.read(settings, 'utf-8'), first);
});

test('agentsMayPush false or absent writes no .claude/settings.json', async () => {
  const off = generatorTree();
  const absent = generatorTree();

  await initGenerator(off, { agentsMayPush: false });
  await initGenerator(absent);

  assert.equal(off.exists(settings), false);
  assert.equal(absent.exists(settings), false);
});

test('agentsMayPush false removes nothing from a push switch that is there', async () => {
  const tree = generatorTree();
  const before = {
    env: { SHARED_CHECKOUT: '1' },
    permissions: { allow: ['Bash(git commit:*)', 'Bash(git push:*)'] },
  };
  writeJson(tree, settings, before);

  await initGenerator(tree, { agentsMayPush: false });

  assert.deepEqual(readJson(tree, settings), before);
});
