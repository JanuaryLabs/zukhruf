import {
  type GeneratorCallback,
  type Tree,
  formatFiles,
  installPackagesTask,
  logger,
  readJson,
  runTasksInSerial,
  visitNotIgnoredFiles,
} from '@nx/devkit';

import { hasPlugin } from '../../migrations/workspace.ts';
import { appDirectory, projectNameOf } from '../app-directory.ts';
import initGenerator from '../init/generator.ts';
import { nxPlugin } from '../nx-plugin.ts';
import {
  fseventsScript,
  rootDependencyNames,
  settleRootDependencies,
} from '../root-dependencies.ts';
import { appPackageVersions as versions } from '../versions.ts';
import { workspaceScope } from '../workspace-scope.ts';
import { wireSdk } from './client/sdk-it.ts';
import { dockerignore } from './image/dockerignore.ts';
import { pairedWeb, writeDockerfile } from './image/image.ts';
import { type App, declaredPort, isNodeApp } from './node-app.ts';
import { eslintConfig } from './project/eslint-config.ts';
import { mergeNodeNxJson, tsxPlugin } from './project/nx-json.ts';
import {
  type ProjectPackageJson,
  completeProjectPackageJson,
  writeProjectPackageJson,
} from './project/package-json.ts';
import { writeTsconfigs } from './project/tsconfigs.ts';
import { esbuild } from './server-build/esbuild/esbuild.ts';
import { serverBuildOf } from './server-build/server-builds.ts';
import { completeEnvExample } from './source/env-example.ts';
import { writeSource } from './source/source.ts';

export interface NodeAppOptions {
  /** The project root, for example `apps/backend`. */
  directory: string;
  /** The port of the server of a new app, 3000 when unset: in `.env.example`, portless and `EXPOSE`. An app that is there keeps its port. */
  port?: number;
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

/**
 * A Hono backend on @hono/node-server: evlog, terminus, a zod env, a
 * Dockerfile whose image reports its commit at /api/healthz, and a generated
 * sdk-it client. It runs `init` first. A second run adds what is missing and
 * keeps what is there (ADR 0017, decision 4); only the Dockerfile is written
 * again, with the web app that pair put in it.
 */
export default async function nodeAppGenerator(
  tree: Tree,
  options: NodeAppOptions,
): Promise<GeneratorCallback> {
  const initTask = await initGenerator(tree);
  const scope = workspaceScope(tree);
  const { projectRoot, name, rootOffset } = appDirectory(options.directory);
  const packageJsonPath = `${projectRoot}/package.json`;
  const own = ownFiles(tree, projectRoot);
  const ownName = own.has(packageJsonPath)
    ? projectNameOf(tree, projectRoot)
    : undefined;
  const ownPort = own.size === 0 ? undefined : declaredPort(tree, projectRoot);
  const port = ownPort ?? options.port ?? 3000;
  if (options.port !== undefined && options.port !== port) {
    logger.warn(
      `${projectRoot} keeps its port ${port}, because a second run changes no value that is there. For ${options.port}, change PORT in .env.example, .env and src/env.ts, and the port in the portless and docker:run targets of package.json. Then run node-app again: it writes the Dockerfile with the port of .env.example.`,
    );
  }
  const serverBuild = esbuild;
  const before = rootDependencyNames(tree);

  const { applicationGenerator } = nxPlugin('@nx/node');
  // @nx/node adds a VS Code launch configuration; the one that was there stays.
  const launchJson = tree.read('.vscode/launch.json');
  // @nx/node registers @nx/js/tsx for an esbuild app; one that was there stays.
  const hadTsxPlugin = hasPlugin(tree, tsxPlugin);
  const appTask = await applicationGenerator(tree, {
    directory: projectRoot,
    framework: 'none',
    bundler: serverBuild.nxBundler,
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
  serverBuild.configure(tree, projectRoot);
  // After configure: it adds the generated-source rule to the default that configure writes (ADR 0019).
  mergeNodeNxJson(tree, hadTsxPlugin, serverBuild.nxBundler);

  // The project is now a new app. Each file that the app had goes back over it.
  const newPackageJson = readJson<ProjectPackageJson>(tree, packageJsonPath);
  for (const [path, content] of own) tree.write(path, content);
  completeProjectPackageJson(tree, projectRoot, newPackageJson);
  completeEnvExample(tree, app);
  writeDockerfile(tree, serverBuildOf(tree, projectRoot), {
    projectRoot,
    projectName,
    port,
    spa: pairedWeb(tree, projectRoot, projectName),
  });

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
    // @nx/js adds the swc toolchain, and nothing here runs it.
    // @nx/node adds tsx to serve an esbuild app, and Node serves it (#9834).
    residue: ['@swc/cli', '@swc/core', '@swc/helpers', 'tsx'],
    // @nx/node brings @parcel/watcher through @nx/jest, and it builds from
    // source only when asked, so its script does not run.
    allowScripts: {
      ...serverBuild.root.allowScripts,
      '@parcel/watcher': false,
      ...fseventsScript,
    },
  });

  await formatFiles(tree);
  return runTasksInSerial(initTask, appTask, () => installPackagesTask(tree));
}
