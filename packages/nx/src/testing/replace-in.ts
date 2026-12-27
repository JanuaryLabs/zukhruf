import assert from 'node:assert/strict';

import type { Tree } from '@nx/devkit';

import { generatedFile } from './generator-tree.ts';

const root = 'apps/backend';

/** Replaces a text in a file, which must hold it once. */
export function replaceText(
  tree: Tree,
  path: string,
  from: string,
  to: string,
): void {
  const content = generatedFile(tree, path);
  assert.equal(content.split(from).length, 2, `${path} has once: ${from}`);
  tree.write(
    path,
    content.replace(from, () => to),
  );
}

/** Replaces each text in a file of the backend, which must hold it once. */
export function replaceIn(
  tree: Tree,
  file: string,
  edits: readonly (readonly [from: string, to: string])[],
): void {
  for (const [from, to] of edits)
    replaceText(tree, `${root}/${file}`, from, to);
}
