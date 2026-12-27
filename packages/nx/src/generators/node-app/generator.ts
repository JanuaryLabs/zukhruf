import {
  type GeneratorCallback,
  type Tree,
  formatFiles,
  installPackagesTask,
  logger,
  readJson,
  readNxJson,
  runTasksInSerial,
  visitNotIgnoredFiles,
} from '@nx/devkit';

import { appDirectory, projectNameOf } from '../app-directory.ts';
import {
  type ServiceKeys,
  composeEntries,
  composePath,
  moveComposeService,
} from '../compose.ts';
import initGenerator from '../init/generator.ts';
import { nxPlugin } from '../nx-plugin.ts';
import {
  fseventsScript,
  rootDependencyNames,
  settleRootDependencies,
  ssh2Scripts,
} from '../root-dependencies.ts';
import { appPackageVersions as versions } from '../versions.ts';
import { workspaceScope } from '../workspace-scope.ts';
import { wireSdk } from './client/sdk-it.ts';
import {
  addAppService,
  appService,
  withAdditions,
} from './image/compose-service.ts';
import { dockerignore, ignoreTests } from './image/dockerignore.ts';
import { pairedWeb, writeDockerfile } from './image/image.ts';
import { addStackSwitches } from './image/stack-switches.ts';
import { addTelemetry, connectTelemetry } from './image/telemetry.ts';
import { type App, declaredPort, freePort, isNodeApp } from './node-app.ts';
import { eslintConfig } from './project/eslint-config.ts';
import { mergeNodeNxJson } from './project/nx-json.ts';
import {
  type ProjectPackageJson,
  completeProjectPackageJson,
  writeBuildTarget,
  writeProjectPackageJson,
} from './project/package-json.ts';
import { writeTsconfigs } from './project/tsconfigs.ts';
import {
  type Bundler,
  buildExecutor,
  serverBuildOf,
  serverBuilds,
} from './server-build/server-builds.ts';
import { completeEnvExample } from './source/env-example.ts';
import { writeSource } from './source/source.ts';

export interface NodeAppOptions {
  /** The project root, for example `apps/backend`. */
  directory: string;
  /** The port of the server of a new app, when unset the first one from 3000 that no other app and no *_PORT of the root env files has: in `.env.example`, portless, `EXPOSE`, and the service and its switches. An app that is there keeps its port. */
  port?: number;
  /** What the image runs: with `esbuild` a bundle, with `none` the TypeScript source. A new app gets `esbuild` when it is unset, and an app that is there keeps what it has. Another value than the app has replaces its `build` target and its Dockerfile. */
  bundler?: Bundler;
}

/** The files of the app before @nx/node writes its own over them. A folder that is no node-app has none. */
function ownFiles(tree: Tree, projectRoot: string): Map<string, Buffer> {
  const files = new Map<string, Buffer>();
  if (!isNodeApp(tree, projectRoot)) return files;
  visitNotIgnoredFiles(tree, projectRoot, (path) => {
    const content = tree.read(path);
    if (content !== null) files.set(path, content);
  });
  return files;
}

/** Gives the service of an app that takes another server build the keys of that build. */
function moveService(tree: Tree, app: App, keys: ServiceKeys): void {
  const moved = Object.values(serverBuilds).some((serverBuild) =>
    moveComposeService(
      tree,
      { name: app.name, ...withAdditions(tree, app.name, keys) },
      withAdditions(tree, app.name, appService(app, serverBuild)),
    ),
  );
  if (moved) return;
  logger.warn(
    `The service ${app.name} in ${composePath} is not the one that node-app wrote, so it stays. serve of ${app.projectRoot} needs the services that a new app of this --bundler gets. Give them these keys, and keep the keys that are your own: ${JSON.stringify(composeEntries(app.name, withAdditions(tree, app.name, keys)))}`,
  );
}

/**
 * A Hono backend on @hono/node-server: evlog, terminus, a zod env, a
 * Dockerfile whose image reports its commit at /api/healthz, its service in the
 * compose.yml of the workspace beside the local telemetry, and a generated
 * sdk-it client. It runs `init` first. A second run adds what is missing and
 * keeps what is there (ADR 0017, decision 4); only the Dockerfile is written
 * again, with the web app that pair put in it. With another `bundler` than the
 * app has, it replaces the `build` target and the service too (ADR 0039).
 */
export default async function nodeAppGenerator(
  tree: Tree,
  options: NodeAppOptions,
): Promise<GeneratorCallback> {
  const { projectRoot, name, rootOffset } = appDirectory(options.directory);
  const newPort = isNodeApp(tree, projectRoot)
    ? undefined
    : freePort(tree, { projectRoot, name }, options.port);
  const initTask = await initGenerator(tree);
  const scope = workspaceScope(tree);
  const packageJsonPath = `${projectRoot}/package.json`;
  const own = ownFiles(tree, projectRoot);
  const ownName = own.has(packageJsonPath)
    ? projectNameOf(tree, projectRoot)
    : undefined;
  const ownPort = own.size === 0 ? undefined : declaredPort(tree, projectRoot);
  const port = ownPort ?? newPort ?? options.port ?? 3000;
  if (options.port !== undefined && options.port !== port) {
    logger.warn(
      `${projectRoot} keeps its port ${port}, because a second run changes no value that is there. For ${options.port}, change PORT in .env.example, .env and src/env.ts, the port in the portless target of package.json, the container port of the service in compose.yml, and its published port in the root .env.example and .env. Then run node-app again: it writes the Dockerfile with the port of .env.example.`,
    );
  }
  const bundler =
    options.bundler ?? (ownName === undefined ? 'esbuild' : undefined);
  const serverBuild =
    bundler === undefined
      ? serverBuildOf(tree, projectRoot)
      : serverBuilds[bundler];
  const switches =
    bundler !== undefined &&
    ownName !== undefined &&
    buildExecutor(tree, projectRoot) !== serverBuild.executor;
  const before = rootDependencyNames(tree);

  const { applicationGenerator } = nxPlugin('@nx/node');
  // @nx/node adds a VS Code launch configuration; the one that was there stays.
  const launchJson = tree.read('.vscode/launch.json');
  const plugins = readNxJson(tree)?.plugins ?? [];
  const appTask = await applicationGenerator(tree, {
    directory: projectRoot,
    framework: 'none',
    bundler: serverBuild.nxBundler,
    // node-app writes eslint.config.mjs. In a workspace whose root has a lint
    // target, the linter of Nx also rewrites the one of every other project.
    linter: 'none',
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
  const projectName = ownName ?? projectNameOf(tree, projectRoot);
  const app: App = { projectRoot, name, projectName, rootOffset, scope, port };

  writeTsconfigs(tree, app);
  writeProjectPackageJson(tree, app);
  tree.write(`${projectRoot}/eslint.config.mjs`, eslintConfig(rootOffset));
  writeSource(tree, app);
  wireSdk(tree, app);
  if (!tree.exists('.dockerignore')) {
    tree.write('.dockerignore', dockerignore);
  }
  ignoreTests(tree, projectRoot);
  serverBuild.configure(tree, projectRoot);
  // After configure: it adds the generated-source rule to the default that configure writes (ADR 0019).
  mergeNodeNxJson(tree, plugins, serverBuild.nxBundler);

  // The project is now a new app. Each file that the app had goes back over it.
  const newPackageJson = readJson<ProjectPackageJson>(tree, packageJsonPath);
  for (const [path, content] of own) tree.write(path, content);
  if (switches) {
    writeBuildTarget(tree, projectRoot, newPackageJson.nx?.targets?.['build']);
    logger.info(
      `${projectRoot} now has the build target and the Dockerfile of --bundler=${bundler}, and the rest of the app is as it was. Its package.json still declares what the other choice needs for the workspace packages it imports: nx run ${projectName}:lint names what is missing. Then run npm install.`,
    );
  }
  completeProjectPackageJson(tree, projectRoot, newPackageJson);
  completeEnvExample(tree, app);
  writeDockerfile(tree, serverBuild, {
    projectRoot,
    projectName,
    port,
    spa: pairedWeb(tree, projectRoot, projectName),
  });
  const service = appService(app, serverBuild);
  const nameTaken = addAppService(tree, app, service);
  if (nameTaken !== undefined) {
    logger.warn(
      `${nameTaken} The serve target of ${projectRoot} must name it too.`,
    );
  }
  if (switches) moveService(tree, app, service);
  addStackSwitches(tree, app);
  for (const step of addTelemetry(tree)) logger.warn(step);
  const byHand = connectTelemetry(tree, app);
  if (byHand !== undefined) logger.info(byHand);

  settleRootDependencies(tree, before, {
    devDependencies: {
      '@sdk-it/cli': versions['@sdk-it/cli'],
      '@sdk-it/openapi': versions['@sdk-it/openapi'],
      '@types/node': versions['@types/node'],
      ...serverBuild.root.devDependencies,
      // @sdk-it/openapi brings @sdk-it/hono, whose peer hono ^5.0.3 would put
      // the newest hono at the root for evlog, @hono/node-server and
      // @zukhruf/authentication beside the backend's exact pin: two copies
      // whose HonoRequest types never match (#7272).
      hono: versions.hono,
      tslib: versions.tslib,
    },
    // @nx/js adds the swc helpers, and nothing here loads them.
    // @nx/node adds tsx to serve an esbuild app, and Node serves it (#9834).
    residue: ['@swc/helpers', 'tsx'],
    // @nx/node brings @parcel/watcher through @nx/jest, and it builds from
    // source only when asked, so its script does not run.
    allowScripts: {
      ...serverBuild.root.allowScripts,
      '@parcel/watcher': false,
      // The gRPC exporter of @opentelemetry/sdk-node brings protobufjs, whose
      // script only warns about its version scheme.
      protobufjs: false,
      ...fseventsScript,
      ...ssh2Scripts,
    },
  });

  await formatFiles(tree);
  return runTasksInSerial(initTask, appTask, () => installPackagesTask(tree));
}
