import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { Tree } from '@nx/devkit';

import {
  generatorTree,
  initializedTree,
} from '../../testing/generator-tree.ts';
import addPlaywrightMcpGitignore from './add-playwright-mcp-gitignore.ts';

const read = (tree: Tree) => tree.read('.gitignore', 'utf-8') ?? '';

test('a repo that ran init before .playwright-mcp/ gets the line once', async () => {
  const tree = await initializedTree();
  tree.write(
    '.gitignore',
    read(tree).replace('# Agent tools\n.playwright-mcp/\n\n', ''),
  );
  assert.doesNotMatch(read(tree), /playwright-mcp/);

  addPlaywrightMcpGitignore(tree);

  assert.equal(read(tree).match(/^\.playwright-mcp\/$/gm)?.length, 1);
  assert.match(read(tree), /\.playwright-mcp\/\n$/);
});

test('a second run writes nothing', async () => {
  const tree = await initializedTree();
  tree.write('.gitignore', 'node_modules/\n');
  addPlaywrightMcpGitignore(tree);
  const first = read(tree);

  addPlaywrightMcpGitignore(tree);

  assert.equal(read(tree), first);
  assert.equal(first, 'node_modules/\n.playwright-mcp/\n');
});

test('a .gitignore that has .playwright-mcp without the slash gets no second line', async () => {
  const tree = await initializedTree();
  tree.write('.gitignore', 'node_modules/\n.playwright-mcp\n');

  addPlaywrightMcpGitignore(tree);

  assert.equal(read(tree), 'node_modules/\n.playwright-mcp\n');
});

test('a repo whose nx.json init did not write keeps its .gitignore', () => {
  const tree = generatorTree();
  tree.write('.gitignore', 'node_modules/\n');

  addPlaywrightMcpGitignore(tree);

  assert.equal(read(tree), 'node_modules/\n');
});
