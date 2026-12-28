import { posix } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { type Tree, getProjects, updateJson } from '@nx/devkit';

import type { AppDirectory } from '../app-directory.ts';
import {
  addComposeService,
  addServiceVolume,
  asRecord,
  composePath,
  readComposeServices,
} from '../compose.ts';
import { isNodeApp } from '../node-app/node-app.ts';
import {
  portlessCommand,
  pullFirst,
} from '../node-app/project/package-json.ts';
import { portlessOfServe } from '../node-app/served-in-stack.ts';
import { configurePortlessProxy } from '../portless-env.ts';
import { tailwindSyncGenerator, webPort } from '../react-app/files.ts';

/** A folder of the workspace, live in the container of the stage `source`. */
const mountLine = (folder: string) => `./${folder}:/workspace/${folder}`;

const sourceOf = (packageRoot: string) => `${packageRoot}/src`;

interface WebService {
  web: AppDirectory & { projectName: string };
  /** The backend that gets /api, with the port of its container. */
  api: AppDirectory & { port: number };
}

interface Manifest {
  nx?: { targets?: { portless?: unknown } };
}

/** The portless target of a web app that Compose serves. */
export const webTarget = (service: string) => ({
  command: portlessCommand(service),
  // The container cannot apply a sync, so the target does it first.
  syncGenerators: [tailwindSyncGenerator],
});

/** Gives the web app the portless target that starts its service. A target that is there stays. */
export function serveInStack(tree: Tree, web: AppDirectory): void {
  updateJson(tree, `${web.projectRoot}/package.json`, (manifest: Manifest) => ({
    ...manifest,
    nx: {
      ...manifest.nx,
      targets: { portless: webTarget(web.name), ...manifest.nx?.targets },
    },
  }));
  configurePortlessProxy(tree);
}

/** Takes the portless target of a paired backend away: it moves the port that the web app sends /api to. A target that a person wrote stays. */
export function removeBackendTarget(tree: Tree, api: AppDirectory): void {
  const command = portlessCommand(api.name);
  const written = [
    portlessOfServe(tree, api),
    // serve can have an edit of after node-app and prisma wrote the target.
    { command },
    { command, dependsOn: ['^up'] },
    { command, dependsOn: pullFirst() },
    { command, dependsOn: pullFirst(['^up']) },
  ];
  updateJson(tree, `${api.projectRoot}/package.json`, (manifest: Manifest) => {
    const { portless } = manifest.nx?.targets ?? {};
    if (written.some((target) => isDeepStrictEqual(portless, target)))
      delete manifest.nx?.targets?.portless;
    return manifest;
  });
}

/** Adds the dev server of a paired web app to compose.yml. Returns what to tell the person when the service of that name is of something else. */
export function addWebService(
  tree: Tree,
  { web, api }: WebService,
): string | undefined {
  const { existing } = addComposeService(tree, {
    name: web.name,
    generator: 'pair',
    comment:
      'A save in a package arrives only through its line in volumes: without one it is lost, with no message.',
    definition: {
      build: {
        context: '.',
        dockerfile: `${api.projectRoot}/Dockerfile`,
        target: 'source',
      },
      environment: {
        NODE_ENV: 'development',
        API_PROXY_TARGET: `http://${api.name}:${api.port}`,
      },
      // A person can give vite.config.ts another port than the one that is published here.
      command: `npx nx run ${web.projectName}:dev --host 0.0.0.0 --port ${webPort} --output-style=stream-without-prefixes`,
      ports: [`127.0.0.1::${webPort}`],
      volumes: [
        mountLine(web.projectRoot),
        ...sharedPackages(tree).map((root) => mountLine(sourceOf(root))),
      ],
      // The stage has the health check of the backend.
      healthcheck: { disable: true },
      develop: { watch: [{ action: 'rebuild', path: 'package-lock.json' }] },
    },
  });
  if (existing === undefined || mounts(existing[web.name], web.projectRoot))
    return undefined;
  return `${web.projectRoot} gets no service in ${composePath}, and so no portless target: the service ${web.name} is there and does not mount ${web.projectRoot}. Give one of the two another name.`;
}

/** The packages whose src a web app can import, in any folder. */
function sharedPackages(tree: Tree): string[] {
  const projects = [...getProjects(tree).values()];
  const apps = projects
    .filter(
      ({ root, projectType }) =>
        projectType === 'application' ||
        isNodeApp(tree, root) ||
        tree.exists(`${root}/src/main.tsx`),
    )
    .map(({ root }) => root);
  return projects
    .map(({ root }) => root)
    .filter(
      (root) =>
        root !== '.' &&
        tree.exists(`${root}/package.json`) &&
        tree.exists(sourceOf(root)) &&
        // The container generates the client of a backend and the one of Prisma as root, and the host could not write them again.
        !apps.some((app) => root === app || root.startsWith(`${app}/`)) &&
        !tree.exists(`${root}/prisma.config.ts`),
    )
    .toSorted();
}

/** Gives a new package its line in each web app of compose.yml. Returns what to do by hand. */
export function mountPackage(tree: Tree, packageRoot: string): string[] {
  if (!sharedPackages(tree).includes(packageRoot)) return [];
  const source = sourceOf(packageRoot);
  const line = mountLine(source);
  return Object.entries(readComposeServices(tree))
    .filter(([, service]) => isWebService(tree, service))
    .filter(([, service]) => !mounts(service, source))
    .filter(([name]) => !addServiceVolume(tree, name, line))
    .map(
      ([name]) =>
        `${composePath} has no list of volumes of its own in the service ${name}, so a save in ${packageRoot} does not reach it. By hand: add ${line} to its volumes.`,
    );
}

/** Whether a service runs the dev server of a web app, whose folder it mounts. */
function isWebService(tree: Tree, service: unknown): boolean {
  return getProjects(tree)
    .values()
    .some(
      ({ root }) =>
        tree.exists(`${root}/vite.config.ts`) && mounts(service, root),
    );
}

/** The name of the service that runs the dev server of a web app. */
export const webServiceOf = (tree: Tree, webRoot: string): string | undefined =>
  Object.entries(readComposeServices(tree)).find(([, service]) =>
    mounts(service, webRoot),
  )?.[0];

/** Whether a service has the mount of a folder, with the options of a person or in the long form too. */
function mounts(service: unknown, folder: string): boolean {
  const volumes = asRecord(service)?.['volumes'];
  if (!Array.isArray(volumes)) return false;
  return volumes.some((volume: unknown) => {
    const [source, target] =
      typeof volume === 'string'
        ? volume.split(':')
        : [asRecord(volume)?.['source'], asRecord(volume)?.['target']];
    return (
      isPath(source, folder) && isPath(target, posix.join('/workspace', folder))
    );
  });
}

const isPath = (value: unknown, path: string) =>
  typeof value === 'string' && posix.join(value, '/') === posix.join(path, '/');
