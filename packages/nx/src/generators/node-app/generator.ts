import {
  type GeneratorCallback,
  type NxJsonConfiguration,
  type PluginConfiguration,
  type Tree,
  formatFiles,
  installPackagesTask,
  readJson,
  runTasksInSerial,
  updateJson,
  writeJson,
} from '@nx/devkit';

import { hasPlugin } from '../../migrations/workspace.ts';
import { addMissingKeys } from '../add-keys.ts';
import { addLines } from '../add-lines.ts';
import { appDirectory, projectNameOf } from '../app-directory.ts';
import initGenerator from '../init/generator.ts';
import {
  addGeneratedSourceDefaults,
  mergeGeneratorDefaults,
  pluginName,
  unique,
  updateTargetDefault,
} from '../init/nx-json.ts';
import { nxPlugin } from '../nx-plugin.ts';
import { addPortlessProxyEnv } from '../portless-env.ts';
import {
  fseventsScript,
  rootDependencyNames,
  settleRootDependencies,
} from '../root-dependencies.ts';
import { appPackageVersions as versions, zukhrufVersion } from '../versions.ts';
import { workspaceScope } from '../workspace-scope.ts';
import {
  appTestTs,
  appTs,
  buildDepsTarget,
  clientManifest,
  clientTsconfig,
  dockerfile,
  dockerignore,
  envExample,
  envTs,
  eslintConfig,
  healthzRouteTs,
  loggingTs,
  openapiTs,
  scriptsTsconfig,
  sdkItConfig,
  serverTs,
  startupTs,
  testingServerTs,
} from './files.ts';

export interface NodeAppOptions {
  /** The project root, for example `apps/backend`. */
  directory: string;
  /** The port of the server in development, in `.env.example`, portless and `EXPOSE`. */
  port?: number;
}

/** The package.json of a project whose targets are in its `nx` key. */
interface ProjectPackageJson {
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

export const createRequireBanner =
  "import { createRequire as nodeCreateRequire } from 'node:module'; const require = nodeCreateRequire(import.meta.url);";

/** The plugin that @nx/node registers to infer serve from a tsx header. */
export const tsxPlugin = '@nx/js/tsx';

/** The plugin that infers serve from the `#!/usr/bin/env node` header of src/server.ts. */
const nodeScriptsPlugin = '@nx/js/node';

/** The plugin entries with @nx/js/node at the end, as @nx/node registers it, unless an entry registers it already. */
export function registerNodeScripts(
  entries: PluginConfiguration[],
): PluginConfiguration[] {
  return entries.some((entry) => pluginName(entry) === nodeScriptsPlugin)
    ? entries
    : [...entries, nodeScriptsPlugin];
}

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

  tree.delete(`${projectRoot}/src/main.ts`);
  tree.delete(`${projectRoot}/src/assets/.gitkeep`);
  writeTsconfigs(tree, projectRoot, rootOffset);
  writeProjectPackageJson(
    tree,
    { projectRoot, name, projectName, port, scope },
    previousServe,
  );
  tree.write(`${projectRoot}/eslint.config.mjs`, eslintConfig(rootOffset));
  tree.write(`${projectRoot}/src/app.ts`, appTs);
  tree.write(`${projectRoot}/src/app.test.ts`, appTestTs);
  tree.write(`${projectRoot}/src/testing/server.ts`, testingServerTs);
  tree.write(`${projectRoot}/src/env.ts`, envTs(port));
  tree.write(`${projectRoot}/src/logging.ts`, loggingTs(name));
  tree.write(`${projectRoot}/src/routes/healthz.route.ts`, healthzRouteTs);
  tree.write(`${projectRoot}/src/server.ts`, serverTs);
  tree.write(`${projectRoot}/src/startup.ts`, startupTs);
  // .env.example is the generator's; .env is the developer's copy.
  tree.write(`${projectRoot}/.env.example`, envExample(port, name));
  if (!tree.exists(`${projectRoot}/.env`)) {
    tree.write(`${projectRoot}/.env`, envExample(port, name));
  }
  wireSdk(tree, { projectRoot, name, projectName, rootOffset, scope });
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
 * @nx/node writes the app tsconfigs with `module: nodenext` and dist as the
 * outDir. The app keeps the workspace base (bundler resolution) and keeps dist
 * free of type-check output: typecheck writes to out-tsc.
 */
function writeTsconfigs(
  tree: Tree,
  projectRoot: string,
  rootOffset: string,
): void {
  const base = `${rootOffset}tsconfig.base.json`;
  writeJson(tree, `${projectRoot}/tsconfig.json`, {
    extends: base,
    files: [],
    include: [],
    references: [
      { path: './tsconfig.app.json' },
      { path: './tsconfig.test.json' },
      { path: './tsconfig.scripts.json' },
    ],
  });
  writeJson(tree, `${projectRoot}/tsconfig.app.json`, {
    extends: base,
    compilerOptions: {
      outDir: 'out-tsc',
      rootDir: 'src',
      tsBuildInfoFile: 'out-tsc/tsconfig.app.tsbuildinfo',
      types: ['node'],
    },
    include: ['src/**/*.ts'],
    exclude: ['src/**/*.test.ts', 'src/testing/**'],
  });
  writeJson(tree, `${projectRoot}/tsconfig.test.json`, {
    extends: base,
    compilerOptions: {
      outDir: 'out-tsc',
      rootDir: 'src',
      tsBuildInfoFile: 'out-tsc/tsconfig.test.tsbuildinfo',
      types: ['node'],
    },
    include: ['src/**/*.test.ts', 'src/testing/**/*.ts'],
    references: [{ path: './tsconfig.app.json' }],
  });
  writeJson(
    tree,
    `${projectRoot}/tsconfig.scripts.json`,
    scriptsTsconfig(rootOffset),
  );
}

/** The image tag of a project name, as @nx/node sanitizes it: `@acme/backend` gives `acme-backend`. */
export function imageTagFor(projectName: string): string {
  return projectName
    .toLowerCase()
    .replace(/[@/]/g, '-')
    .replace(/[^a-z0-9._-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
}

interface ProjectIdentity {
  projectRoot: string;
  name: string;
  projectName: string;
  port: number;
  scope: string;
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
function writeProjectPackageJson(
  tree: Tree,
  app: ProjectIdentity,
  previousServe: ProjectTargets['serve'],
): void {
  const imageTag = imageTagFor(app.projectName);
  updateJson(
    tree,
    `${app.projectRoot}/package.json`,
    (packageJson: ProjectPackageJson) => {
      const targets = { ...packageJson.nx?.targets };
      // Workspace libraries are bundled, so nothing is copied at deploy time;
      // prune-lockfile alone writes the runtime manifest and lockfile.
      delete targets['copy-workspace-modules'];
      delete targets['prune'];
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
          ...targets,
          build: buildTarget(app.projectRoot),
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

interface SdkOptions {
  projectRoot: string;
  name: string;
  projectName: string;
  rootOffset: string;
  scope: string;
}

function wireSdk(tree: Tree, options: SdkOptions): void {
  const { projectRoot, name, projectName, rootOffset, scope } = options;
  const packageName = `@${scope}/${name}-client`;
  tree.write(`${projectRoot}/openapi.ts`, openapiTs(name));
  tree.write(
    `${projectRoot}/sdk-it.config.ts`,
    sdkItConfig(projectName, name, packageName),
  );
  const stubPath = `${projectRoot}/.sdk-it/package.json`;
  if (!tree.exists(stubPath)) {
    tree.write(stubPath, clientManifest(packageName, projectName));
  }
  const tsconfigPath = `${projectRoot}/.sdk-it/tsconfig.json`;
  if (!tree.exists(tsconfigPath)) {
    tree.write(tsconfigPath, clientTsconfig(rootOffset));
  }
  // A path, not a glob: npm matches workspace globs without `dot`, so
  // `apps/*/.sdk-it` never links the package.
  updateJson(tree, 'package.json', (packageJson: { workspaces?: string[] }) => {
    packageJson.workspaces = unique([
      ...(packageJson.workspaces ?? []),
      `${projectRoot}/.sdk-it`,
    ]);
    return packageJson;
  });
  addLines(
    tree,
    '.gitignore',
    '**/.sdk-it/*\n!**/.sdk-it/package.json\n!**/.sdk-it/tsconfig.json\n',
  );
  addLines(tree, '.prettierignore', '.sdk-it\n');
}

/**
 * The nx.json keys of a backend. An executor-keyed default wins over a
 * name-keyed one (Nx takes the first key that matches and never merges two),
 * so the esbuild entry keeps the Tailwind sync generator of the `build`
 * default away from a backend build. The esbuild entry also gets the
 * generated-source rule of init, which the `build` entry has (ADR 0019).
 */
function mergeNodeNxJson(tree: Tree, hadTsxPlugin: boolean): void {
  updateJson(tree, 'nx.json', (nxJson: NxJsonConfiguration) => {
    nxJson.plugins = registerNodeScripts(
      (nxJson.plugins ?? []).filter(
        (entry) => hadTsxPlugin || pluginName(entry) !== tsxPlugin,
      ),
    );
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
    addGeneratedSourceDefaults(nxJson);
    addPortlessProxyEnv(nxJson);
    // sdk-it.config.ts imports the root CLI, and openapi.ts the root
    // @sdk-it/openapi. Outside production, their closure stays out of the
    // pruned runtime lockfile of the app.
    nxJson.namedInputs ??= {};
    nxJson.namedInputs['production'] = unique([
      ...(nxJson.namedInputs['production'] ?? ['default']),
      '!{projectRoot}/sdk-it.config.{js,ts,mjs,mts}',
      '!{projectRoot}/openapi.ts',
    ]);
    nxJson.generators = mergeGeneratorDefaults(nxJson.generators, '@nx/node', {
      application: {
        framework: 'none',
        bundler: 'esbuild',
        linter: 'eslint',
        unitTestRunner: 'none',
        e2eTestRunner: 'none',
        docker: false,
      },
    });
    return nxJson;
  });
}
