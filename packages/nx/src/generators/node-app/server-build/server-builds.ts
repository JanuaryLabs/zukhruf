import { type Tree, readJson } from '@nx/devkit';

import type { ServerBuild } from './contract.ts';
import { esbuild } from './esbuild/esbuild.ts';

const serverBuilds: readonly ServerBuild[] = [esbuild];

/** The server build that an app has: the one with the executor of its `build` target. */
export function serverBuildOf(tree: Tree, projectRoot: string): ServerBuild {
  const executor = readJson<{
    nx?: { targets?: { build?: { executor?: string } } };
  }>(tree, `${projectRoot}/package.json`).nx?.targets?.build?.executor;
  const serverBuild = serverBuilds.find((known) => known.executor === executor);
  if (serverBuild === undefined) {
    const found =
      executor === undefined ? 'no executor' : `the executor ${executor}`;
    const known = serverBuilds.map((build) => build.executor).join(', ');
    throw new Error(
      `The build target of ${projectRoot} has ${found}, so the generator does not know how its image gets the server's code. It knows ${known}.`,
    );
  }
  return serverBuild;
}
