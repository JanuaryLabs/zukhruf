import assert from 'node:assert/strict';
import { test } from 'node:test';

import { readJson, writeJson } from '@nx/devkit';

import { generatorTree } from '../../testing/generator-tree.ts';
import initGenerator from './generator.ts';

const settings = '.claude/settings.json';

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

test('agentsMayPush false or absent writes no .claude/settings.json', async () => {
  const off = generatorTree();
  const absent = generatorTree();

  await initGenerator(off, { agentsMayPush: false });
  await initGenerator(absent);

  assert.equal(off.exists(settings), false);
  assert.equal(absent.exists(settings), false);
});
