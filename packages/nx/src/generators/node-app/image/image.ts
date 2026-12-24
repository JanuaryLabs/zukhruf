import { type Tree, readJson } from '@nx/devkit';

import type { Image, ServerBuild } from '../server-build/contract.ts';

/** Writes the Dockerfile that the server build of an app gives, for the workspaces that the root has now. */
export function writeDockerfile(
  tree: Tree,
  serverBuild: ServerBuild,
  image: Omit<Image, 'workspaces'>,
): void {
  const { workspaces = [] } = readJson<{ workspaces?: string[] }>(
    tree,
    'package.json',
  );
  tree.write(
    `${image.projectRoot}/Dockerfile`,
    serverBuild.dockerfile({ ...image, workspaces }),
  );
}
