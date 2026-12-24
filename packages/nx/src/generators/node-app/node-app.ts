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

/** Reads an option that names a node-app, or stops when the folder is not one. */
export function nodeAppDirectory(tree: Tree, directory: string): AppDirectory {
  const app = appDirectory(directory);
  if (!tree.exists(`${app.projectRoot}/sdk-it.config.ts`)) {
    throw new Error(
      `${app.projectRoot} has no sdk-it.config.ts, so it is not a node-app. Run @zukhruf/nx:node-app ${app.projectRoot} first.`,
    );
  }
  return app;
}

/** PORT is the generator's line in .env.example, so it is the one line worth reading. */
export function portOf(tree: Tree, projectRoot: string): number {
  const example = tree.read(`${projectRoot}/.env.example`, 'utf-8') ?? '';
  const match = /^PORT=(\d+)$/m.exec(example);
  return match ? Number(match[1]) : 3000;
}
