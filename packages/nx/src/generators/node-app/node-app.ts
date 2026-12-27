import { parseEnv } from 'node:util';

import { type Tree, getProjects } from '@nx/devkit';

import { type AppDirectory, appDirectory } from '../app-directory.ts';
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
  /** The port of the server in development. */
  port: number;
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

/** PORT is the generator's line in .env.example, so it is the one line worth reading. */
export function declaredPort(
  tree: Tree,
  projectRoot: string,
): number | undefined {
  const example = tree.read(`${projectRoot}/.env.example`, 'utf-8') ?? '';
  const match = /^PORT=(\d+)$/m.exec(example);
  return match ? Number(match[1]) : undefined;
}

/** The port of a new app: the one asked for, or the first from 3000 that is free. Stops when the workspace has given the asked one to another service. */
export function freePort(
  tree: Tree,
  app: Pick<App, 'projectRoot' | 'name'>,
  asked: number | undefined,
): number {
  const taken = takenPorts(tree, app);
  if (asked === undefined) {
    return (
      Array.from({ length: taken.size + 1 }, (_, index) => 3000 + index).find(
        (port) => !taken.has(port),
      ) ?? 3000
    );
  }
  const owner = taken.get(asked);
  if (owner !== undefined) {
    throw new Error(
      `${owner} has the port ${asked}, and two servers cannot listen on one port of this machine. Give ${app.projectRoot} another --port, or leave it out to get a free one.`,
    );
  }
  return asked;
}

/** Who has each port of this machine that the workspace gives out, without the app itself. */
function takenPorts(
  tree: Tree,
  { projectRoot, name }: Pick<App, 'projectRoot' | 'name'>,
): Map<number, string> {
  const apps = [...getProjects(tree).values()]
    .map(({ root }) => root)
    .filter((root) => root !== projectRoot && isNodeApp(tree, root))
    .map((root) => [declaredPort(tree, root), root] as const);
  const published = ['.env.example', '.env'].flatMap((path) =>
    Object.entries(parseEnv(tree.read(path, 'utf-8') ?? ''))
      .filter(
        ([key]) =>
          key.endsWith('_PORT') && key !== `${variablePrefix(name)}_PORT`,
      )
      .map(([key, value]) => [Number(value), `${key} of ${path}`] as const),
  );
  return new Map(
    [...published, ...apps].flatMap(([port, owner]) =>
      port === undefined ? [] : [[port, owner] as const],
    ),
  );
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
