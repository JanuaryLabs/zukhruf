import type { Tree } from '@nx/devkit';

import {
  type AppDirectory,
  appDirectory,
} from '../../generators/app-directory.ts';
import {
  ComposeFileError,
  addFirstVariables,
  asRecord,
  composePath,
  readComposeServices,
} from '../../generators/compose.ts';
import { entryStart } from '../../generators/env-file.ts';
import {
  builtDockerfile,
  compileCache,
  isWrittenService,
} from '../../generators/node-app/image/compose-service.ts';
import { usesCompose } from '../../generators/node-app/served-in-stack.ts';
import { migrateBackends } from '../workspace.ts';

const name = 'keep-compile-cache-in-watch';
const variable = 'NODE_COMPILE_CACHE';

/**
 * #11732, ADR 0043 decision 8: the watch of a backend keeps the compile cache
 * of Node, so a restart after a saved file is faster. The image keeps none.
 */
export default async function keepCompileCacheInWatch(
  tree: Tree,
): Promise<{ nextSteps: string[] }> {
  return migrateBackends(tree, name, (root) => {
    const app = appDirectory(root);
    if (!usesCompose(tree, app)) return [];
    try {
      return keepCache(tree, app);
    } catch (error) {
      if (!(error instanceof ComposeFileError)) throw error;
      return [cannotChange(app)];
    }
  });
}

type App = Pick<AppDirectory, 'projectRoot' | 'name'>;

function keepCache(tree: Tree, app: App): string[] {
  const part = `${app.name}-build`;
  const services = readComposeServices(tree);
  const isNamed = [app.name, part].some((service) =>
    namesCache(asRecord(services[service])?.['environment']),
  );
  if (isNamed) return [];
  const ownFiles = filesWithCache(
    tree,
    app.projectRoot,
    builtDockerfile(services, app.name) ?? `${app.projectRoot}/Dockerfile`,
  );
  if (ownFiles.length > 0) {
    return [
      `${ownFiles.join(' and ')} ${ownFiles.length === 1 ? 'names' : 'name'} ${variable}, and a value in ${composePath} would win over yours, so yours is kept and ${composePath} stays. For the cache of the watch of ${app.projectRoot} instead: remove yours, and give ${part} in ${composePath} the environment ${JSON.stringify(compileCache(app.name))}`,
    ];
  }
  const isAdded =
    isWrittenService(tree, app) &&
    addFirstVariables(tree, part, compileCache(app.name));
  return isAdded ? [] : [cannotChange(app)];
}

const cannotChange = ({ projectRoot, name: service }: App): string =>
  `${composePath} has no service ${service} with a part ${service}-build that this migration can change, so it stays, and each restart of the watch of ${projectRoot} compiles its packages again. By hand: give the service that runs node --watch the environment ${JSON.stringify(compileCache(service))}`;

/** The env files and the Dockerfile of the app that name the variable: the `environment` of Compose wins over them, also with an empty value. */
function filesWithCache(
  tree: Tree,
  root: string,
  dockerfile: string,
): string[] {
  const entry = new RegExp(entryStart(variable), 'm');
  const instruction = new RegExp(String.raw`^(?!\s*#).*\b${variable}\b`, 'm');
  return (
    [
      [`${root}/.env`, entry],
      [`${root}/.env.example`, entry],
      [dockerfile, instruction],
    ] as const
  )
    .filter(([path, names]) => names.test(tree.read(path, 'utf-8') ?? ''))
    .map(([path]) => path);
}

/** Compose takes an environment as a map or as a list, `- KEY=value`. */
const namesCache = (environment: unknown): boolean =>
  Array.isArray(environment)
    ? environment.some((entry) =>
        /^NODE_COMPILE_CACHE(?:=|$)/.test(String(entry)),
      )
    : Object.hasOwn(asRecord(environment) ?? {}, variable);
