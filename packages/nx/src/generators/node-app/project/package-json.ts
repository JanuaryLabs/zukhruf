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
    executor?: string;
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
 * The serve of a backend. @nx/js/node infers its command, `node --watch
 * src/server.ts` in the project root, from the header of src/server.ts; Nx
 * loads the project's .env into it. @nx/node writes serve as continuous,
 * which a project value overrides over the discrete target default. NODE_ENV
 * is production, as in every setup (ADR 0016), and NODE_NO_WARNINGS is 1, as
 * logging.ts logs each warning. A serve that node-app wrote before has no
 * executor, and keeps what other generators added to it, such as the `^up`
 * of prisma (#4868). The serve of @nx/node, with its executor, is replaced.
 */
function serveTarget(previous: ProjectTargets['serve']) {
  const own = previous?.executor === undefined ? previous : undefined;
  return {
    ...own,
    dependsOn: unique([...(own?.dependsOn ?? []), '^build']),
    options: {
      ...own?.options,
      env: addMissingKeys(own?.options?.env, {
        NODE_ENV: 'production',
        NODE_NO_WARNINGS: '1',
      }),
    },
  };
}

/**
 * The app manifest is its deploy manifest: `prune-lockfile` copies its
 * dependencies into dist/package.json, and @nx/dependency-checks keeps them
 * right, because the bundle leaves each npm package external.
 */
export function writeProjectPackageJson(
  tree: Tree,
  app: App,
  previousServe: ProjectTargets['serve'],
): void {
  const imageTag = imageTagFor(app.projectName);
  updateJson(
    tree,
    `${app.projectRoot}/package.json`,
    (packageJson: ProjectPackageJson) => {
      packageJson.type = 'module';
      packageJson.scripts = {};
      packageJson.dependencies = {
        ...packageJson.dependencies,
        '@godaddy/terminus': versions['@godaddy/terminus'],
        '@hono/node-server': versions['@hono/node-server'],
        '@sdk-it/hono': versions['@sdk-it/hono'],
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
        // reads it: an application bundles, so its manifest declares the npm
        // packages of each workspace package it imports, not the package.
        projectType: 'application',
        targets: {
          ...packageJson.nx?.targets,
          'build-deps': buildDepsTarget,
          serve: serveTarget(previousServe),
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
