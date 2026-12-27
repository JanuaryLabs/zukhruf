import { type Tree, updateJson } from '@nx/devkit';

import { addMissingKeys } from '../../add-keys.ts';
import { unique } from '../../init/nx-json.ts';
import {
  appPackageVersions as versions,
  zukhrufVersion,
} from '../../versions.ts';
import { buildDepsTarget } from '../client/sdk-it.ts';
import type { App } from '../node-app.ts';

/** The package.json of a project whose targets are in its `nx` key. */
export interface ProjectPackageJson {
  name?: string;
  type?: string;
  scripts?: Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  nx?: { projectType?: string; targets?: ProjectTargets };
}

/** The targets of a project, with the fields of `serve` that node-app reads. */
type ProjectTargets = Record<string, unknown> & {
  serve?: {
    dependsOn?: string[];
    options?: { env?: Record<string, string> };
  };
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

/**
 * The serve of a backend. @nx/js/node infers its command, `node --watch
 * --import … src/server.ts` in the project root, from the header of
 * src/server.ts; Nx loads the project's .env into it. @nx/node writes serve as continuous,
 * which a project value overrides over the discrete target default. NODE_ENV
 * is production, as in every setup (ADR 0016). The serve that an app has keeps
 * what other generators added to it, such as the `^up` of prisma (#4868).
 */
function serveTarget(own: ProjectTargets['serve']) {
  return {
    ...own,
    dependsOn: unique([...(own?.dependsOn ?? []), '^build']),
    options: {
      ...own?.options,
      env: addMissingKeys(own?.options?.env, {
        NODE_ENV: 'production',
        ...jsonOnlyEnv,
      }),
    },
  };
}

/**
 * The app manifest is its deploy manifest: the image installs its
 * dependencies, and manifest/dependency-checks keeps them right for its server
 * build.
 */
export function writeProjectPackageJson(tree: Tree, app: App): void {
  const imageTag = imageTagFor(app.projectName);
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
        '@godaddy/terminus': versions['@godaddy/terminus'],
        '@hono/node-server': versions['@hono/node-server'],
        '@hono/otel': versions['@hono/otel'],
        '@opentelemetry/api': versions['@opentelemetry/api'],
        '@opentelemetry/sdk-node': versions['@opentelemetry/sdk-node'],
        '@opentelemetry/semantic-conventions':
          versions['@opentelemetry/semantic-conventions'],
        '@sdk-it/hono': versions['@sdk-it/hono'],
        '@zukhruf/async': zukhrufVersion,
        '@zukhruf/evlog': zukhrufVersion,
        evlog: versions.evlog,
        hono: versions.hono,
        zod: versions.zod,
      };
      // The harness of the tests starts the server with it. The image installs
      // no devDependencies.
      packageJson.devDependencies = {
        ...packageJson.devDependencies,
        '@zukhruf/process': zukhrufVersion,
      };
      packageJson.nx = {
        ...packageJson.nx,
        // @nx/node writes no projectType into package.json. @zukhruf/eslint
        // reads it: a bundled application declares the npm packages of each
        // workspace package it imports, not the package.
        projectType: 'application',
        targets: {
          ...targets,
          'build-deps': buildDepsTarget,
          serve: serveTarget(undefined),
          portless: {
            command: `portless --name ${app.name}.${app.scope} --app-port ${app.port} -- nx run ${app.projectName}:serve --output-style=stream-without-prefixes`,
          },
          'docker:build': {
            command: `docker build --file ${app.projectRoot}/Dockerfile --build-arg BUILD_SHA=$(git rev-parse HEAD) --tag ${imageTag} .`,
            options: { cwd: '{workspaceRoot}' },
          },
          'docker:run': {
            command: `docker run --rm --publish ${app.port}:${app.port} ${imageTag}`,
          },
        },
      };
      return packageJson;
    },
  );
}

/** Writes the `build` target of an app, as a whole. */
export function writeBuildTarget(
  tree: Tree,
  projectRoot: string,
  build: unknown,
): void {
  updateJson(
    tree,
    `${projectRoot}/package.json`,
    (packageJson: ProjectPackageJson) => ({
      ...packageJson,
      nx: {
        ...packageJson.nx,
        targets: { ...packageJson.nx?.targets, build },
      },
    }),
  );
}

/**
 * Adds what the manifest of a new app has and the manifest of the app lacks.
 * A target that is there stays as a whole, except that serve gets each
 * variable and dependency that it lacks.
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
        targets: {
          ...addMissingKeys<unknown>(own.nx?.targets, {
            ...newApp.nx?.targets,
          }),
          serve: serveTarget(own.nx?.targets?.serve),
        },
      },
    }),
  );
}
