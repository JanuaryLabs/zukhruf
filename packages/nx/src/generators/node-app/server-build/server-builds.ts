import { type Tree, readJson } from '@nx/devkit';

import type { ServerBuild } from './contract.ts';
import { esbuild } from './esbuild/esbuild.ts';
import { none } from './none/none.ts';

/** Each server build by its value of `--bundler`. */
export const serverBuilds = { esbuild, none } satisfies Record<
  string,
  ServerBuild
>;

export type Bundler = keyof typeof serverBuilds;

export function buildExecutor(
  tree: Tree,
  projectRoot: string,
): string | undefined {
  return readJson<{
    nx?: { targets?: { build?: { executor?: string } } };
  }>(tree, `${projectRoot}/package.json`).nx?.targets?.build?.executor;
}

/** The server build that an app has: the one with the executor of its `build` target. */
export function serverBuildOf(tree: Tree, projectRoot: string): ServerBuild {
  const executor = buildExecutor(tree, projectRoot);
  const serverBuild = Object.values(serverBuilds).find(
    (known) => known.executor === executor,
  );
  if (serverBuild === undefined) {
    const found =
      executor === undefined ? 'no executor' : `the executor ${executor}`;
    const bundlers = Object.keys(serverBuilds).join('|');
    throw new Error(
      `The build target of ${projectRoot} has ${found}, so the generator does not know how its image gets the server's code. Run @zukhruf/nx:node-app ${projectRoot} --bundler=${bundlers} to replace that target and the Dockerfile.`,
    );
  }
  return serverBuild;
}
