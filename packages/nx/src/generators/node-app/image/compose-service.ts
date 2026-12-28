import { posix } from 'node:path';

import type { Tree } from '@nx/devkit';

import {
  type ServiceKeys,
  addComposeService,
  asRecord,
  composePath,
  readComposeServices,
} from '../../compose.ts';
import type { App } from '../node-app.ts';
import type { ServerBuild } from '../server-build/contract.ts';
import { sourceArguments } from '../start-command.ts';

/** The start of each variable that configures the service of an app. */
export function variablePrefix(name: string): string {
  return name.toUpperCase().replace(/[^A-Z0-9]/g, '_');
}

/** Bounds the log of a container, which Docker keeps whole by default. */
export const logging = {
  driver: 'json-file',
  options: { 'max-size': '10m', 'max-file': '3' },
};

/** The image that a laptop builds for a service. Two workspaces of one scope are two projects of Compose. */
export const localImage = (service: string) =>
  `\${COMPOSE_PROJECT_NAME}-${service}`;

/** What an app needs in production, where it runs the image of a registry. */
export const pulledKeys = {
  // A new image has the tag of the one before it.
  pull_policy: 'always',
  restart: 'unless-stopped',
  logging,
};

/** The HEALTHCHECK of the image has no start interval, so Docker would ask for the first time after 5 s. */
export const healthcheck = { start_period: '60s', start_interval: '250ms' };

/** Only for the watch: the start that fills the cache is slower than one with none (#11732). */
export const compileCache = (name: string) => ({
  NODE_COMPILE_CACHE: `\${${variablePrefix(name)}_WATCH:+/tmp/node-compile-cache}`,
});

/** The service of an app always has its two parts. */
export interface AppServiceKeys extends ServiceKeys {
  parts: NonNullable<ServiceKeys['parts']>;
}

/** The service that the one of an app extends: its name has the variable of the image. */
function baseService(name: string): string {
  return `${name}-build\${${variablePrefix(name)}_IMAGE:+-off}`;
}

/** The part that the service of an app extends in production, where an image is named. */
export const pulledPart = (name: string) => `${name}-build-off`;

/**
 * The service of an app. What builds it and runs its source is in a part that
 * it extends while `<NAME>_IMAGE` is empty. With an image it extends the other
 * part, because `up --build` builds each service that has a `build`, whatever
 * its `pull_policy`.
 */
export function appService(
  app: Pick<App, 'projectRoot' | 'name' | 'port'>,
  { watchStage }: Pick<ServerBuild, 'watchStage'>,
): AppServiceKeys {
  const { projectRoot, name, port } = app;
  const variable = variablePrefix(name);
  // A tag of its own, so the tag of the image never names the stage of a laptop.
  const watchTag =
    watchStage.name === 'runtime' ? '' : `\${${variable}_WATCH:+-watch}`;
  const image = `\${${variable}_IMAGE:-${localImage(name)}${watchTag}}`;
  return {
    definition: {
      extends: { service: baseService(name) },
      image,
      healthcheck,
      env_file: [
        {
          path: `\${${variable}_ENV_FILE:-${projectRoot}/.env}`,
          required: false,
        },
      ],
      // The app's .env has HOST=127.0.0.1, which no published port reaches in a container.
      environment: { HOST: '0.0.0.0', PORT: port },
      ports: [`127.0.0.1:\${${variable}_PORT:-0}:${port}`],
    },
    parts: {
      [`${name}-build`]: {
        comment: `Part of ${name} while ${variable}_IMAGE is empty. It never starts by itself: put its profile in no .env.`,
        definition: {
          build: {
            context: '.',
            dockerfile: `${projectRoot}/Dockerfile`,
            args: { BUILD_SHA: '${BUILD_SHA:-local}' },
            // Unset, the variable leaves it empty, which is the last stage.
            ...(watchStage.name === 'runtime'
              ? {}
              : { target: `\${${variable}_WATCH:+${watchStage.name}}` }),
          },
          // The key that always stays is first: yaml gives a comment above the first key to the
          // map, and a switch of --bundler must see a comment above a key that goes.
          environment: { ...compileCache(name), ...watchStage.environment },
          // Unset, the variable leaves it empty, and Docker then runs the CMD of the image.
          command: `\${${variable}_WATCH:+node --watch ${sourceArguments(projectRoot).join(' ')}}`,
          develop: {
            watch: [
              {
                action: 'sync',
                path: `${projectRoot}/src`,
                target: `${watchStage.folder}/${projectRoot}/src`,
                initial_sync: true,
              },
              { action: 'rebuild', path: `${projectRoot}/package.json` },
              { action: 'rebuild', path: 'package-lock.json' },
            ],
          },
        },
      },
      [pulledPart(name)]: {
        comment: `Part of ${name} while ${variable}_IMAGE names an image: with no build, up --build pulls it. Compose refuses a service with no image.`,
        definition: { image, ...pulledKeys },
      },
    },
  };
}

/** The keys with what prisma, dokploy and the telemetry added to the service that is there, so a move of the service keeps it. */
export function withAdditions(
  tree: Tree,
  name: string,
  { definition, parts }: AppServiceKeys,
): AppServiceKeys {
  const services = readComposeServices(tree);
  const { depends_on } = asRecord(services[name]) ?? {};
  return {
    definition: {
      ...definition,
      ...(depends_on === undefined ? {} : { depends_on }),
    },
    parts: Object.fromEntries(
      Object.entries(parts).map(([part, own]) => {
        const { environment, networks, labels } =
          asRecord(services[part]) ?? {};
        const { CONNECTION_STRING } = asRecord(environment) ?? {};
        const added: Record<string, unknown> = {};
        if (CONNECTION_STRING !== undefined) {
          added['environment'] = {
            ...asRecord(own.definition['environment']),
            CONNECTION_STRING,
          };
        }
        if (part === pulledPart(name)) {
          if (networks !== undefined) added['networks'] = networks;
          if (labels !== undefined) added['labels'] = labels;
        }
        return [part, { ...own, definition: { ...own.definition, ...added } }];
      }),
    ),
  };
}

/** Returns what to tell the person when the service of that name is of another app. */
export function addAppService(
  tree: Tree,
  { projectRoot, name }: Pick<App, 'projectRoot' | 'name'>,
  keys: ServiceKeys,
): string | undefined {
  const { existing } = addComposeService(tree, {
    name,
    generator: 'node-app',
    ...keys,
  });
  const built = builtDockerfile(existing, name);
  if (built === undefined || built.startsWith(`${projectRoot}/`)) {
    return undefined;
  }
  return `${projectRoot} gets no service in ${composePath}: the service ${name} is there and builds ${built}, not ${projectRoot}/Dockerfile. Add a service of another name by hand.`;
}

/** Whether compose.yml has a service for the app that builds its Dockerfile. */
export function buildsApp(
  tree: Tree,
  { projectRoot, name }: Pick<App, 'projectRoot' | 'name'>,
): boolean {
  const built = builtDockerfile(readComposeServices(tree), name);
  return built?.startsWith(`${projectRoot}/`) === true;
}

/** Whether the service of the app in compose.yml is the one of node-app, with or without edits of a person. */
export function isWrittenService(
  tree: Tree,
  app: Pick<App, 'projectRoot' | 'name'>,
): boolean {
  const service = asRecord(readComposeServices(tree)[app.name]);
  return (
    buildsApp(tree, app) &&
    asRecord(service?.['extends'])?.['service'] === baseService(app.name)
  );
}

/** The Dockerfile that a service builds, or undefined when the file does not say it as a path of the workspace. */
export function builtDockerfile(
  services: Record<string, unknown> | undefined,
  name: string,
): string | undefined {
  const service = asRecord(services?.[name]);
  const base = asRecord(service?.['extends'])?.['service'];
  // The base while each variable of its name is empty.
  const part =
    typeof base === 'string'
      ? asRecord(services?.[base.replaceAll(/\$\{[^}]*\}/g, '')])
      : undefined;
  const build = service?.['build'] ?? part?.['build'];
  const {
    context = '.',
    dockerfile = 'Dockerfile',
    dockerfile_inline: inline,
  } = typeof build === 'string'
    ? { context: build }
    : (asRecord(build) ?? { context: null });
  if (
    typeof context !== 'string' ||
    typeof dockerfile !== 'string' ||
    inline !== undefined ||
    [context, dockerfile].some((path) => /^\/|\$|:/.test(path))
  ) {
    return undefined;
  }
  return posix.join(context, dockerfile);
}
