import type { Tree } from '@nx/devkit';

import { type AppDirectory, appDirectory } from '../app-directory.ts';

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
  /** The port of the server in development. */
  port: number;
}

/**
 * The line of src/server.ts from which @nx/js/node infers `serve`, and the mark
 * of a node-app: a backend can drop sdk-it.config.ts with its generated client,
 * but it needs this line to serve (#10124).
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

/** PORT is the generator's line in .env.example, so it is the one line worth reading. */
export function declaredPort(
  tree: Tree,
  projectRoot: string,
): number | undefined {
  const example = tree.read(`${projectRoot}/.env.example`, 'utf-8') ?? '';
  const match = /^PORT=(\d+)$/m.exec(example);
  return match ? Number(match[1]) : undefined;
}

/** Reads the port of a node-app, or stops when its .env.example does not say it. */
export function portOf(tree: Tree, projectRoot: string): number {
  const port = declaredPort(tree, projectRoot);
  if (port === undefined) {
    throw new Error(
      `${projectRoot}/.env.example has no line PORT=<number>, so the port of the server is not known. Add the line with the port that the server listens on.`,
    );
  }
  return port;
}
