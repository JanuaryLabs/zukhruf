import {
  type GeneratorCallback,
  type NxJsonConfiguration,
  type Tree,
  formatFiles,
  installPackagesTask,
  readJson,
  runTasksInSerial,
  updateJson,
} from '@nx/devkit';

import { hasPlugin } from '../../migrations/workspace.ts';
import { appDirectory, projectNameOf } from '../app-directory.ts';
import initGenerator from '../init/generator.ts';
import { unique, updateTargetDefault } from '../init/nx-json.ts';
import { nxPlugin } from '../nx-plugin.ts';
import {
  fseventsScript,
  rootDependencyNames,
  settleRootDependencies,
} from '../root-dependencies.ts';
import { appPackageVersions as versions } from '../versions.ts';
import { workspaceScope } from '../workspace-scope.ts';
import { wireSdk } from './client/sdk-it.ts';
import { dockerfile, dockerignore } from './files.ts';
import type { App } from './node-app.ts';
import { eslintConfig } from './project/eslint-config.ts';
import { mergeNodeNxJson, tsxPlugin } from './project/nx-json.ts';
import {
  type ProjectPackageJson,
  writeProjectPackageJson,
} from './project/package-json.ts';
import { writeTsconfigs } from './project/tsconfigs.ts';
import { writeSource } from './source/source.ts';

export interface NodeAppOptions {
  /** The project root, for example `apps/backend`. */
  directory: string;
  /** The port of the server in development, in `.env.example`, portless and `EXPOSE`. */
  port?: number;
}

export const createRequireBanner =
  "import { createRequire as nodeCreateRequire } from 'node:module'; const require = nodeCreateRequire(import.meta.url);";

const tsSolutionTsconfigInput = {
  json: '{workspaceRoot}/tsconfig.json',
  fields: ['extends', 'files', 'include'],
};

/**
 * A Hono backend on @hono/node-server: evlog, terminus, a zod env, one ESM
 * esbuild bundle, a Dockerfile whose image reports its commit at /api/healthz,
 * and a generated sdk-it client. It runs `init` first.
 */
export default async function nodeAppGenerator(
  tree: Tree,
  options: NodeAppOptions,
): Promise<GeneratorCallback> {
  const initTask = await initGenerator(tree);
  const scope = workspaceScope(tree);
  const { projectRoot, name, rootOffset } = appDirectory(options.directory);
  const port = options.port ?? 3000;
  const before = rootDependencyNames(tree);

  const { applicationGenerator } = nxPlugin('@nx/node');
  // @nx/node adds a VS Code launch configuration; the one that was there stays.
  const launchJson = tree.read('.vscode/launch.json');
  // @nx/node writes its own serve over the one that is there (#4868).
  const previousServe = tree.exists(`${projectRoot}/package.json`)
    ? readJson<ProjectPackageJson>(tree, `${projectRoot}/package.json`).nx
        ?.targets?.serve
    : undefined;
  // @nx/node registers @nx/js/tsx for an esbuild app; one that was there stays.
  const hadTsxPlugin = hasPlugin(tree, tsxPlugin);
  const appTask = await applicationGenerator(tree, {
    directory: projectRoot,
    framework: 'none',
    bundler: 'esbuild',
    linter: 'eslint',
    unitTestRunner: 'none',
    e2eTestRunner: 'none',
    docker: false,
    useProjectJson: false,
    port,
    skipFormat: true,
  });
  if (launchJson === null) {
    tree.delete('.vscode/launch.json');
  } else {
    tree.write('.vscode/launch.json', launchJson);
  }
  const projectName = projectNameOf(tree, projectRoot);
  const app: App = { projectRoot, name, projectName, rootOffset, scope, port };

  writeTsconfigs(tree, app);
  writeProjectPackageJson(tree, app, previousServe);
  tree.write(`${projectRoot}/eslint.config.mjs`, eslintConfig(rootOffset));
  writeSource(tree, app);
  wireSdk(tree, app);
  tree.write(
    `${projectRoot}/Dockerfile`,
    dockerfile({
      projectRoot,
      projectName,
      port,
      workspaces:
        readJson<{ workspaces?: string[] }>(tree, 'package.json').workspaces ??
        [],
    }),
  );
  if (!tree.exists('.dockerignore')) {
    tree.write('.dockerignore', dockerignore);
  }
  configureBuild(tree, projectRoot);
  mergeNodeNxJson(tree, hadTsxPlugin);

  settleRootDependencies(tree, before, {
    devDependencies: {
      '@sdk-it/cli': versions['@sdk-it/cli'],
      '@sdk-it/openapi': versions['@sdk-it/openapi'],
      '@types/node': versions['@types/node'],
      esbuild: versions.esbuild,
      // @sdk-it/openapi brings @sdk-it/hono, whose peer hono ^5.0.3 would put
      // the newest hono at the root for evlog, @hono/node-server and
      // @zukhruf/authentication beside the backend's exact pin: two copies
      // whose HonoRequest types never match (#7272).
      hono: versions.hono,
      tslib: versions.tslib,
    },
    // @nx/js adds the swc toolchain, and nothing here runs it: esbuild
    // bundles and typescript-eslint parses.
    // @nx/node adds tsx to serve an esbuild app, and Node serves it (#9834).
    residue: ['@swc/cli', '@swc/core', '@swc/helpers', 'tsx'],
    // esbuild's postinstall puts the native binary in place of its JS
    // wrapper. @nx/node brings @parcel/watcher through @nx/jest, and it
    // builds from source only when asked, so its script does not run.
    allowScripts: {
      esbuild: true,
      '@parcel/watcher': false,
      ...fseventsScript,
    },
  });

  await formatFiles(tree);
  return runTasksInSerial(initTask, appTask, () => installPackagesTask(tree));
}

/**
 * One ESM bundle in place of the CommonJS build of @nx/node. With `thirdParty`
 * unset, @nx/esbuild leaves each npm package external, also one that a bundled
 * workspace library imports, and inlines the workspace libraries.
 * `declaration: false` stops the executor from taking `declaration` from the
 * `composite` of the base tsconfig. The development configuration skips the
 * type check; typecheck and the production build keep it. The banner gives
 * the ESM bundle a `require` for an external CommonJS package.
 */
function buildTarget(projectRoot: string) {
  return {
    executor: '@nx/esbuild:esbuild',
    outputs: ['{options.outputPath}'],
    defaultConfiguration: 'production',
    options: {
      platform: 'node',
      target: 'esnext',
      bundle: true,
      format: ['esm'],
      main: `${projectRoot}/src/server.ts`,
      tsConfig: `${projectRoot}/tsconfig.app.json`,
      outputPath: `${projectRoot}/dist`,
      assets: [],
      declaration: false,
      sourcemap: true,
      esbuildOptions: { banner: { js: createRequireBanner } },
    },
    configurations: {
      development: { skipTypeCheck: true },
      production: {},
    },
  };
}

/**
 * The build of the app and its default in nx.json. An executor-keyed default
 * wins over a name-keyed one (Nx takes the first key that matches and never
 * merges two), so the esbuild entry keeps the Tailwind sync generator of the
 * `build` default away from a backend build. mergeNodeNxJson runs after this:
 * it gives the esbuild entry the generated-source rule of init, which the
 * `build` entry has (ADR 0019).
 */
function configureBuild(tree: Tree, projectRoot: string): void {
  updateJson(
    tree,
    `${projectRoot}/package.json`,
    (packageJson: ProjectPackageJson) => {
      const targets = { ...packageJson.nx?.targets };
      // Workspace libraries are bundled, so nothing is copied at deploy time;
      // prune-lockfile alone writes the runtime manifest and lockfile.
      delete targets['copy-workspace-modules'];
      delete targets['prune'];
      targets['build'] = buildTarget(projectRoot);
      packageJson.nx = { ...packageJson.nx, targets };
      return packageJson;
    },
  );
  updateJson(tree, 'nx.json', (nxJson: NxJsonConfiguration) => {
    updateTargetDefault(nxJson, '@nx/esbuild:esbuild', (entry) => ({
      ...entry,
      cache: true,
      dependsOn: unique([...(entry.dependsOn ?? []), '^build']),
      inputs: unique([
        ...(entry.inputs ?? []),
        'production',
        '^production',
        tsSolutionTsconfigInput,
      ]),
    }));
    return nxJson;
  });
}
