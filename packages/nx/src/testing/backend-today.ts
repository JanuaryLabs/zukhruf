import type { Tree } from '@nx/devkit';

import nodeAppGenerator from '../generators/node-app/generator.ts';
import type { Bundler } from '../generators/node-app/server-build/server-builds.ts';
import prismaGenerator from '../generators/prisma/generator.ts';
import { generatorTree } from './generator-tree.ts';
import { restoreDefaultPorts } from './restore-default-ports.ts';
import { restoreOptionalEndpoint } from './restore-optional-endpoint.ts';
import { restoreSpanProcessors } from './restore-span-processors.ts';
import { restoreTerminus } from './restore-terminus.ts';

/** The other generators of a workspace, which add files and lines to the backend's. */
export type Stack = (tree: Tree) => Promise<void>;

/** No other generator. */
export const backendAlone: Stack = async () => {};

/** prisma's db package in `packages/db`, for the backend. */
export const withDatabase: Stack = async (tree) => {
  await prismaGenerator(tree, {
    directory: 'packages/db',
    backend: 'apps/backend',
  });
};

/** The workspace that today's generators write: node-app's backend in `apps/backend`, then `stack` over it, with the span processors from before #11901. */
export async function freshBackend(
  stack: Stack = backendAlone,
  bundler: Bundler = 'esbuild',
): Promise<Tree> {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend', bundler });
  await stack(tree);
  restoreSpanProcessors(tree);
  return tree;
}

/**
 * A workspace as today's generators write it: node-app's backend in
 * `apps/backend`, then `stack` over it, with the ports of 0.8.850, and the stop
 * and the optional OTLP endpoint of 0.8.858. With no `stack`, the backend is
 * alone.
 * A migration test compares it with the workspace it migrates.
 */
export async function backendToday(
  stack: Stack = backendAlone,
  bundler: Bundler = 'esbuild',
): Promise<Tree> {
  const tree = await freshBackend(stack, bundler);
  restoreDefaultPorts(tree);
  restoreTerminus(tree);
  restoreOptionalEndpoint(tree);
  return tree;
}
