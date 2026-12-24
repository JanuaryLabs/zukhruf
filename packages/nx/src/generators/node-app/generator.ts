import {
  type GeneratorCallback,
  type Tree,
  formatFiles,
  installPackagesTask,
  readJson,
  runTasksInSerial,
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
import { writeDockerfile } from './image/image.ts';
import type { App } from './node-app.ts';
import { eslintConfig } from './project/eslint-config.ts';
import { mergeNodeNxJson, tsxPlugin } from './project/nx-json.ts';
import {
  type ProjectPackageJson,
  writeProjectPackageJson,
} from './project/package-json.ts';
import { writeTsconfigs } from './project/tsconfigs.ts';
import { esbuild } from './server-build/esbuild/esbuild.ts';
import { writeSource } from './source/source.ts';

export interface NodeAppOptions {
  /** The project root, for example `apps/backend`. */
  directory: string;
  /** The port of the server in development, in `.env.example`, portless and `EXPOSE`. */
  port?: number;
}

/**
 * A Hono backend on @hono/node-server: evlog, terminus, a zod env, a
 * Dockerfile whose image reports its commit at /api/healthz, and a generated
 * sdk-it client. It runs `init` first.
 */
export default async function nodeAppGenerator(
  tree: Tree,
  options: NodeAppOptions,
): Promise<GeneratorCallback> {
  const initTask = await initGenerator(tree);
  const scope = workspaceScope(tree);
  const { projectRoot, name, rootOffset } = appDirectory(options.directory);
  const port = options.port ?? 3000;
  const serverBuild = esbuild;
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
  const projectName = projectNameOf(tree, projectRoot);
  const app: App = { projectRoot, name, projectName, rootOffset, scope, port };

  writeTsconfigs(tree, app);
  writeProjectPackageJson(tree, app, previousServe);
  tree.write(`${projectRoot}/eslint.config.mjs`, eslintConfig(rootOffset));
  writeSource(tree, app);
  wireSdk(tree, app);
  writeDockerfile(tree, serverBuild, { projectRoot, projectName, port });
  if (!tree.exists('.dockerignore')) {
    tree.write('.dockerignore', dockerignore);
  }
  serverBuild.configure(tree, projectRoot);
  // After configure: it adds the generated-source rule to the default that configure writes (ADR 0019).
  mergeNodeNxJson(tree, hadTsxPlugin, serverBuild.nxBundler);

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
