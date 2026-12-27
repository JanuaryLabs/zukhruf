import type { Tree } from '@nx/devkit';

import nodeAppGenerator from '../generators/node-app/generator.ts';
import type { Bundler } from '../generators/node-app/server-build/server-builds.ts';
import { generatorTree } from './generator-tree.ts';

/** The other generators of a workspace, which add files and lines to the backend's. */
export type Stack = (tree: Tree) => Promise<void>;

/** No other generator. */
export const backendAlone: Stack = async () => {};

/**
 * A workspace as today's generators write it: node-app's backend in
 * `apps/backend`, then `stack` over it. With no `stack`, the backend is alone.
 * A migration test compares it with the workspace it migrates.
 */
export async function backendToday(
  stack: Stack = backendAlone,
  bundler: Bundler = 'esbuild',
): Promise<Tree> {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend', bundler });
  await stack(tree);
  return tree;
}
