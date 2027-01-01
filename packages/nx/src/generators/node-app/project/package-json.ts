import { type Tree, updateJson } from '@nx/devkit';

import { addMissingKeys } from '../../add-keys.ts';
import {
  appPackageVersions as versions,
  zukhrufVersion,
} from '../../versions.ts';
import type { App } from '../node-app.ts';
import { portlessOfServe } from '../served-in-stack.ts';

/** The package.json of a project whose targets are in its `nx` key. */
export interface ProjectPackageJson {
  name?: string;
  type?: string;
  scripts?: Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  nx?: { projectType?: string; targets?: ProjectTargets };
}

/** The targets of a project, with the fields that the generators and the migrations read. */
type ProjectTargets = Record<string, unknown> & {
  serve?: {
    command?: string;
    dependsOn?: string[];
    options?: { env?: Record<string, string> };
  };
  portless?: { command?: string; dependsOn?: string[] };
};

/** The image tag of a project name, as @nx/node sanitizes it: `@acme/backend` gives `acme-backend`. */
export function imageTagFor(projectName: string): string {
  return projectName
    .toLowerCase()
    .replace(/[@/]/g, '-')
    .replace(/[^a-z0-9._-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
}

/**
 * Keeps a line that is not JSON out of the log: Node's own line for a warning
 * of the process, which logging.ts logs, and the plain line that the
 * OpenTelemetry SDK prints at info when a collector refuses a batch, beside
 * its JSON line at error.
 */
export const jsonOnlyEnv = { NODE_NO_WARNINGS: '1', OTEL_LOG_LEVEL: 'warn' };

/** What src/testing/stack.ts imports. */
export const testDependencies = {
  '@zukhruf/compose-stack': zukhrufVersion,
  '@zukhruf/docker': zukhrufVersion,
  '@zukhruf/docker-reaper': zukhrufVersion,
  '@zukhruf/fs': zukhrufVersion,
};

/** What the span processors of src/instrumentation.ts import. */
export const spanDependencies = {
  '@opentelemetry/exporter-trace-otlp-proto':
    versions['@opentelemetry/exporter-trace-otlp-proto'],
  '@opentelemetry/sdk-trace': versions['@opentelemetry/sdk-trace'],
};

/** The command of `serve`. It names the service, so its end stops no other service of the stack. */
export function serveCommand(service: string): string {
  return `docker compose up --build --watch ${service}`;
}

/** The image that each Dockerfile of node-app and prisma starts from. */
export const baseImage = 'node:lts-alpine';

/** The target that refreshes the base image before serve and portless (ADR 0046). */
export const pullTargetName = 'pull-base-image';

/** `docker compose build --pull` does not move the tag of this machine, so the build of serve would go back to the old image. */
export const pullTarget = {
  command: `docker pull ${baseImage} || echo "The registry did not give ${baseImage}, so serve builds on the one that this machine has."`,
};

/**
 * The `dependsOn` of serve and portless: the pull first. A list that a generator wrote (none, or `^up` of prisma) also gets "...",
 * which keeps the default one of nx.json. A list of a person replaced that default on purpose, so it gets none.
 */
export const pullFirst = <T>(dependsOn: readonly T[] = []): (T | string)[] => {
  const others = dependsOn.filter((entry) => entry !== pullTargetName);
  const generated =
    others.length === 0 || (others.length === 1 && others[0] === '^up');
  return [pullTargetName, ...(generated ? ['...'] : []), ...others];
};

/** The command of the portless target of a service that Compose serves. */
export const portlessCommand = (service: string) =>
  `portless compose up --build --watch ${service}`;

/**
 * The app manifest is its deploy manifest: the image installs its
 * dependencies, and manifest/dependency-checks keeps them right for its server
 * build.
 */
export function writeProjectPackageJson(tree: Tree, app: App): void {
  updateJson(
    tree,
    `${app.projectRoot}/package.json`,
    (packageJson: ProjectPackageJson) => {
      const targets = { ...packageJson.nx?.targets };
      // The image installs from the root lockfile, and not from the output of these.
      delete targets['prune-lockfile'];
      delete targets['copy-workspace-modules'];
      delete targets['prune'];
      packageJson.type = 'module';
      packageJson.scripts = {};
      packageJson.dependencies = {
        ...packageJson.dependencies,
        '@hono/node-server': versions['@hono/node-server'],
        '@hono/otel': versions['@hono/otel'],
        '@opentelemetry/api': versions['@opentelemetry/api'],
        '@opentelemetry/exporter-logs-otlp-http':
          versions['@opentelemetry/exporter-logs-otlp-http'],
        ...spanDependencies,
        '@opentelemetry/instrumentation-runtime-node':
          versions['@opentelemetry/instrumentation-runtime-node'],
        '@opentelemetry/resources': versions['@opentelemetry/resources'],
        '@opentelemetry/sdk-logs': versions['@opentelemetry/sdk-logs'],
        '@opentelemetry/sdk-node': versions['@opentelemetry/sdk-node'],
        '@opentelemetry/semantic-conventions':
          versions['@opentelemetry/semantic-conventions'],
        '@zukhruf/async': zukhrufVersion,
        '@zukhruf/evlog': zukhrufVersion,
        '@zukhruf/shutdown': zukhrufVersion,
        evlog: versions.evlog,
        hono: versions.hono,
        zod: versions.zod,
      };
      packageJson.devDependencies = {
        ...packageJson.devDependencies,
        ...testDependencies,
      };
      packageJson.nx = {
        ...packageJson.nx,
        // @nx/node writes no projectType into package.json. @zukhruf/eslint
        // reads it: a bundled application declares the npm packages of each
        // workspace package it imports, not the package.
        projectType: 'application',
        targets: {
          ...targets,
          serve: {
            command: serveCommand(app.name),
            dependsOn: pullFirst(),
          },
          [pullTargetName]: pullTarget,
        },
      };
      return packageJson;
    },
  );
}

/**
 * The builds of the backend's dependencies, with their generators. The stage
 * `watch` of the Dockerfile runs it, and the client's `sdk` through
 * `^build-deps`, before sdk-it reads the backend's types. Nx makes a target
 * with no command a no-op.
 */
export const buildDepsTarget = { dependsOn: ['^build'] };

/** Writes each of `targets` into the package.json of an app, as a whole. */
export function writeTargets(
  tree: Tree,
  projectRoot: string,
  targets: Record<string, unknown>,
): void {
  updateJson(
    tree,
    `${projectRoot}/package.json`,
    (packageJson: ProjectPackageJson) => ({
      ...packageJson,
      nx: {
        ...packageJson.nx,
        targets: { ...packageJson.nx?.targets, ...targets },
      },
    }),
  );
}

/** Gives a backend that Compose serves its portless target. One that is there stays. */
export function completePortless(tree: Tree, app: App): void {
  const portless = portlessOfServe(tree, app);
  if (portless === undefined) return;
  updateJson(
    tree,
    `${app.projectRoot}/package.json`,
    (own: ProjectPackageJson) => ({
      ...own,
      nx: {
        ...own.nx,
        targets: addMissingKeys<unknown>(own.nx?.targets, { portless }),
      },
    }),
  );
}

/**
 * Adds what the manifest of a new app has and the manifest of the app lacks.
 * A target that is there stays as a whole.
 */
export function completeProjectPackageJson(
  tree: Tree,
  projectRoot: string,
  newApp: ProjectPackageJson,
): void {
  updateJson(
    tree,
    `${projectRoot}/package.json`,
    (own: ProjectPackageJson) => ({
      ...addMissingKeys<unknown>({ ...own }, { ...newApp }),
      dependencies: addMissingKeys(own.dependencies, {
        ...newApp.dependencies,
      }),
      devDependencies: addMissingKeys(own.devDependencies, {
        ...newApp.devDependencies,
      }),
      nx: {
        ...addMissingKeys<unknown>({ ...own.nx }, { ...newApp.nx }),
        targets: addMissingKeys<unknown>(own.nx?.targets, {
          ...newApp.nx?.targets,
        }),
      },
    }),
  );
}
