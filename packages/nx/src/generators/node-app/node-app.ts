import type { Tree } from '@nx/devkit';

import { type AppDirectory, appDirectory } from '../app-directory.ts';
import { declaredHostPort } from '../host-port.ts';
import { variablePrefix } from './image/compose-service.ts';

/** The backend that node-app writes. */
export interface App {
  projectRoot: string;
  /** The last folder of the project root. */
  name: string;
  /** The name that Nx gives the project. */
  projectName: string;
  /** The path from the project root to the workspace root, for example `../../`. */
  rootOffset: string;
  /** The scope of the workspace, with no `@`. */
  scope: string;
  /** The port that the server listens on in its container. */
  port: number;
  /** The port of this machine that reaches it. */
  hostPort: number;
}

/**
 * The line of src/server.ts that marks a node-app: a backend can drop
 * sdk-it.config.ts with its generated client (#10124). @nx/js/node infers a
 * `serve` from it, which the one of package.json replaces.
 */
export const serveHeader = '// @nx-target-name: serve';

/** Whether node-app wrote the project in the folder. */
export function isNodeApp(tree: Tree, projectRoot: string): boolean {
  const server = tree.read(`${projectRoot}/src/server.ts`, 'utf-8') ?? '';
  return server.split(/\r?\n/).includes(serveHeader);
}

/** Reads an option that names a node-app, or stops when the folder is not one. */
export function nodeAppDirectory(tree: Tree, directory: string): AppDirectory {
  const app = appDirectory(directory);
  if (!isNodeApp(tree, app.projectRoot)) {
    throw new Error(
      `${app.projectRoot} has no src/server.ts with the line "${serveHeader}", so it is not a node-app. Run @zukhruf/nx:node-app ${app.projectRoot} first.`,
    );
  }
  return app;
}

/** The port of the container of a new app: only the one of this machine can be taken by another stack. */
export const containerPort = 3000;

/** PORT is the generator's line in .env.example, so it is the one line worth reading. */
export function declaredPort(
  tree: Tree,
  projectRoot: string,
): number | undefined {
  const example = tree.read(`${projectRoot}/.env.example`, 'utf-8') ?? '';
  const match = /^PORT=(\d+)$/m.exec(example);
  return match ? Number(match[1]) : undefined;
}

/** The variable of the root env files with the port of this machine that reaches an app. */
export function hostPortVariable(name: string): string {
  return `${variablePrefix(name)}_PORT`;
}

/** Reads the port of this machine that reaches a node-app, or stops when the root env files do not say it. */
export function hostPortOf(
  tree: Tree,
  { projectRoot, name }: Pick<AppDirectory, 'projectRoot' | 'name'>,
): number {
  const variable = hostPortVariable(name);
  const port = declaredHostPort(tree, variable);
  if (port === undefined) {
    throw new Error(
      `The root .env.example has no line ${variable}=<number>, so the port of this machine that reaches ${projectRoot} is not known. Run @zukhruf/nx:node-app ${projectRoot} first, which writes it.`,
    );
  }
  return port;
}

/** Reads the port that a node-app listens on in its container, or stops when its .env.example does not say it. */
export function portOf(tree: Tree, projectRoot: string): number {
  const port = declaredPort(tree, projectRoot);
  if (port === undefined) {
    throw new Error(
      `${projectRoot}/.env.example has no line PORT=<number>, so the port of the server is not known. Add the line with the port that the server listens on.`,
    );
  }
  return port;
}
