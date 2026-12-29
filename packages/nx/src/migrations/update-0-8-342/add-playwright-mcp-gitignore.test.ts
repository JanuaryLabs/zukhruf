import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { Tree } from '@nx/devkit';

import { initializedTree } from '../../testing/generator-tree.ts';
import addPlaywrightMcpGitignore from './add-playwright-mcp-gitignore.ts';

const read = (tree: Tree) => tree.read('.gitignore', 'utf-8') ?? '';

test('a second run writes nothing', async () => {
  const tree = await initializedTree();
  tree.write('.gitignore', 'node_modules/\n');
  addPlaywrightMcpGitignore(tree);
  const first = read(tree);

  addPlaywrightMcpGitignore(tree);

  assert.equal(read(tree), first);
  assert.equal(first, 'node_modules/\n.playwright-mcp/\n');
});
