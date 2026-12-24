import { type Tree, getProjects, readJson } from '@nx/devkit';

import type { Image, ServerBuild } from '../server-build/contract.ts';

/** The projects that a Dockerfile of node-app or pair builds, the backend first: its `--projects` list. */
export function builtProjects(
  dockerfile: string,
  projectName: string,
): string[] {
  const list = /--projects (\S+)/.exec(dockerfile)?.[1];
  return list === undefined ? [projectName] : list.split(',');
}

/**
 * The web app that the image of a backend serves, from its Dockerfile. The
 * manifests do not say it: a web app can use the client with no pair, and
 * after pair ran on two web apps both use it, but the image serves the last.
 */
export function pairedWeb(
  tree: Tree,
  projectRoot: string,
  projectName: string,
): Image['spa'] {
  const path = `${projectRoot}/Dockerfile`;
  const dockerfile = tree.read(path, 'utf-8');
  if (dockerfile === null) return undefined;
  const [, web] = builtProjects(dockerfile, projectName);
  if (web === undefined) return undefined;
  const project = getProjects(tree).get(web);
  if (project === undefined) {
    throw new Error(
      `${path} builds ${web}, which is no project of the workspace, so the generator does not know which web app the image serves. Run @zukhruf/nx:pair with the web app first, or take ${web} out of --projects in that file.`,
    );
  }
  return { projectName: web, projectRoot: project.root };
}

/** Writes the Dockerfile that the server build of an app gives, for the workspaces that the root has now. */
export function writeDockerfile(
  tree: Tree,
  serverBuild: ServerBuild,
  image: Omit<Image, 'workspaces' | 'packageName'>,
): void {
  const { name: packageName } = readJson<{ name: string }>(
    tree,
    `${image.projectRoot}/package.json`,
  );
  const { workspaces = [] } = readJson<{ workspaces?: string[] }>(
    tree,
    'package.json',
  );
  tree.write(
    `${image.projectRoot}/Dockerfile`,
    serverBuild.dockerfile({ ...image, packageName, workspaces }),
  );
}
