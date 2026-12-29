import {
  type GeneratorCallback,
  type Tree,
  formatFiles,
  logger,
  names,
  readJson,
  updateJson,
} from '@nx/devkit';

import { addMissingKeys } from '../add-keys.ts';
import {
  type AppDirectory,
  appDirectory,
  projectNameOf,
} from '../app-directory.ts';
import { authClientPath, trustPortless } from '../auth/web-origin.ts';
import { insertAt } from '../insert-at.ts';
import { writeDockerfile } from '../node-app/image/image.ts';
import { hostPortOf, nodeAppDirectory, portOf } from '../node-app/node-app.ts';
import { serverBuildOf } from '../node-app/server-build/server-builds.ts';
import { notFoundMarker } from '../node-app/source/app.ts';
import { envSchemaMarker } from '../node-app/source/env.ts';
import { apiProxyTarget, unpairedPort } from '../react-app/files.ts';
import sdkItGenerator from '../sdk-it/generator.ts';
import { appPackageVersions as versions } from '../versions.ts';
import {
  apiTs,
  constantUiMountCode,
  legacyUiMount,
  uiMount,
  uiMountCode,
  uiRootEnvTs,
  uiRouteImport,
  uiRouteTs,
} from './files.ts';
import {
  addWebService,
  removeBackendTarget,
  serveInStack,
} from './web-service.ts';

export interface PairOptions {
  /** The project root of a node-app, for example `apps/backend`. */
  api: string;
  /** The project root of a react-app, for example `apps/web`. */
  web: string;
}

/**
 * app.ts mounts the UI route only when UI_ROOT is set, and env.ts declares it.
 * An older mount of pair is replaced.
 */
function mountUi(tree: Tree, apiRoot: string): void {
  const appPath = `${apiRoot}/src/app.ts`;
  const app = tree.read(appPath, 'utf-8');
  if (app === null) {
    throw new Error(`${appPath} does not exist.`);
  }
  if (app.includes(uiRouteImport)) {
    const moved = app
      .replace(legacyUiMount, uiMount)
      .replace(constantUiMountCode, uiMountCode);
    // Without its constant, another line that reads uiRoot does not compile.
    if (moved !== app && !/\buiRoot\b/.test(moved)) tree.write(appPath, moved);
  } else {
    insertAt(
      tree,
      appPath,
      notFoundMarker,
      `\n${uiMount}\n${notFoundMarker}`,
      'mount the UI route in it',
    );
  }
  const envPath = `${apiRoot}/src/env.ts`;
  if (!tree.read(envPath, 'utf-8')?.includes('UI_ROOT:')) {
    insertAt(
      tree,
      envPath,
      envSchemaMarker,
      `${envSchemaMarker}${uiRootEnvTs}`,
      'declare UI_ROOT in it',
    );
  }
  tree.write(`${apiRoot}/src/routes/ui.route.ts`, uiRouteTs);
}

/** The dev server of a web app that is new sends /api to the paired backend. A target that a person wrote stays. */
function proxyToApi(tree: Tree, path: string, api: AppDirectory): void {
  const config = tree.read(path, 'utf-8') ?? '';
  const alone = apiProxyTarget(unpairedPort);
  if (!config.includes(alone)) return;
  tree.write(
    path,
    config.replace(alone, () => apiProxyTarget(hostPortOf(tree, api))),
  );
}

/**
 * Pairs a react-app with a node-app: the web gets the generated client, which
 * the sdk-it generator writes first when the api has none, and the api serves
 * the web build and puts it in its image. The dev server of the web becomes a
 * service of compose.yml, which its portless target starts (ADR 0044). The app
 * generators never name each other, so pairing is one explicit step that is
 * safe to run again. The web depends on the api only through the client
 * library: an app-to-app edge would make dependency-checks ask the web for the
 * runtime dependencies of the api, and fail @nx/enforce-module-boundaries.
 */
export default async function pairGenerator(
  tree: Tree,
  options: PairOptions,
): Promise<GeneratorCallback | undefined> {
  const api = nodeAppDirectory(tree, options.api);
  const { projectRoot: apiRoot, name: apiDirectory } = api;
  const web = appDirectory(options.web);
  const { projectRoot: webRoot } = web;
  if (!tree.exists(`${webRoot}/vite.config.ts`)) {
    throw new Error(
      `${webRoot} has no vite.config.ts, so it is not a react-app. Run @zukhruf/nx:react-app ${webRoot} first.`,
    );
  }
  const port = portOf(tree, apiRoot);
  const serverBuild = serverBuildOf(tree, apiRoot);
  const apiName = projectNameOf(tree, apiRoot);
  const webName = projectNameOf(tree, webRoot);
  const clientPath = `${apiRoot}/.sdk-it/package.json`;
  const installTask = tree.exists(clientPath)
    ? undefined
    : await sdkItGenerator(tree, { directory: apiRoot });
  const client = readJson<{ name: string }>(tree, clientPath);

  updateJson(
    tree,
    `${webRoot}/package.json`,
    (packageJson: { dependencies?: Record<string, string> }) => {
      // The web bundles the client, so the runtime dependencies of the client
      // are in the manifest of the web (dependency-checks of a bundled app).
      packageJson.dependencies = addMissingKeys(packageJson.dependencies, {
        [client.name]: '*',
        'fast-content-type-parse': versions['fast-content-type-parse'],
        zod: versions.zod,
      });
      return packageJson;
    },
  );
  tree.write(
    `${webRoot}/src/api.ts`,
    apiTs(client.name, `create${names(apiDirectory).className}`),
  );
  proxyToApi(tree, `${webRoot}/vite.config.ts`, api);
  mountUi(tree, apiRoot);
  writeDockerfile(tree, serverBuild, {
    projectRoot: apiRoot,
    projectName: apiName,
    port,
    spa: { projectName: webName, projectRoot: webRoot },
  });
  const nameTaken = addWebService(tree, {
    web: { ...web, projectName: webName },
    api: { ...api, port },
  });
  removeBackendTarget(tree, api);
  if (nameTaken === undefined) {
    serveInStack(tree, web);
    // An auth before pair had no portless target to read.
    const step = tree.exists(`${webRoot}/${authClientPath}`)
      ? trustPortless(tree, webRoot, api)
      : undefined;
    if (step !== undefined) logger.warn(step);
  } else {
    logger.warn(nameTaken);
  }

  await formatFiles(tree);
  return installTask;
}
