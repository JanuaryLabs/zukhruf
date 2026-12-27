import assert from 'node:assert/strict';

import type { Tree } from '@nx/devkit';

import { generatedFile } from './generator-tree.ts';

const root = 'apps/backend';

/** Replaces each text in a file of the backend, which must hold it once. */
export function replaceIn(
  tree: Tree,
  file: string,
  edits: readonly (readonly [from: string, to: string])[],
): void {
  const path = `${root}/${file}`;
  let content = generatedFile(tree, path);
  for (const [from, to] of edits) {
    assert.equal(content.split(from).length, 2, `${path} has once: ${from}`);
    content = content.replace(from, () => to);
  }
  tree.write(path, content);
}
