import {
  type GeneratorCallback,
  type NxJsonConfiguration,
  type Tree,
  formatFiles,
  installPackagesTask,
  logger,
  readJson,
  runTasksInSerial,
  updateJson,
  writeJson,
} from '@nx/devkit';

import { addMissingKeys } from '../add-keys.ts';
import { addLines } from '../add-lines.ts';
import { projectNameOf } from '../app-directory.ts';
import { scriptsTsconfig } from '../init/files.ts';
import initGenerator from '../init/generator.ts';
import { production, unique } from '../init/nx-json.ts';
import {
  addBelow,
  ignoreClientOutput,
} from '../node-app/image/dockerignore.ts';
import { pairedWeb, writeDockerfile } from '../node-app/image/image.ts';
import { nodeAppDirectory, portOf } from '../node-app/node-app.ts';
import {
  type ProjectPackageJson,
  buildDepsTarget,
} from '../node-app/project/package-json.ts';
import { serverBuildOf } from '../node-app/server-build/server-builds.ts';
import { healthzRouteTs } from '../node-app/source/healthz-route.ts';
import {
  rootDependencyNames,
  settleRootDependencies,
} from '../root-dependencies.ts';
import { appPackageVersions as versions } from '../versions.ts';
import { workspaceScope } from '../workspace-scope.ts';
import {
  clientGitignore,
  clientManifest,
  clientScripts,
  clientTsconfig,
  documentedHealthzTs,
  openapiTs,
  sdkItConfigTs,
} from './files.ts';

export interface SdkItOptions {
  /** The project root of a node-app, for example `apps/backend`. */
  directory: string;
}

/**
 * The generated client of a node-app: the sdk-it config, the committed stub of
 * the client package, and what builds, checks and ignores them. It runs `init`
 * first. A second run keeps each file that is there; only the Dockerfile is
 * written again, because npm ci needs the manifest of the new workspace.
 */
export default async function sdkItGenerator(
  tree: Tree,
  options: SdkItOptions,
): Promise<GeneratorCallback> {
  const { projectRoot, name, rootOffset } = nodeAppDirectory(
    tree,
    options.directory,
  );
  const projectName = projectNameOf(tree, projectRoot);
  const packageName = `@${workspaceScope(tree)}/${name}-client`;
  const image = {
    projectRoot,
    projectName,
    port: portOf(tree, projectRoot),
    spa: pairedWeb(tree, projectRoot, projectName),
  };
  const serverBuild = serverBuildOf(tree, projectRoot);

  // After the checks, so a run that stops has written nothing.
  const initTask = await initGenerator(tree);
  const before = rootDependencyNames(tree);

  for (const [path, content] of [
    ['openapi.ts', openapiTs(name)],
    ['sdk-it.config.ts', sdkItConfigTs(projectName, name, packageName)],
    ['.sdk-it/package.json', clientManifest(packageName, projectName)],
    ['.sdk-it/tsconfig.json', clientTsconfig(rootOffset)],
  ] as const) {
    const file = `${projectRoot}/${path}`;
    if (!tree.exists(file)) tree.write(file, content);
  }
  typeCheckScripts(tree, projectRoot, rootOffset);
  addWorkspace(tree, `${projectRoot}/.sdk-it`);
  leaveOutOfProduction(tree);
  ignoreClient(tree);
  const isDocumented = documentHealthz(tree, projectRoot);
  updateJson(
    tree,
    `${projectRoot}/package.json`,
    (packageJson: ProjectPackageJson) => ({
      ...packageJson,
      ...(isDocumented
        ? {
            dependencies: addMissingKeys(packageJson.dependencies, {
              '@sdk-it/hono': versions['@sdk-it/hono'],
            }),
          }
        : {}),
      nx: {
        ...packageJson.nx,
        targets: addMissingKeys<unknown>(packageJson.nx?.targets, {
          'build-deps': buildDepsTarget,
        }),
      },
    }),
  );
  writeDockerfile(tree, serverBuild, image);

  const { dependencies } = readJson<ProjectPackageJson>(
    tree,
    `${projectRoot}/package.json`,
  );
  settleRootDependencies(tree, before, {
    devDependencies: {
      '@sdk-it/cli': versions['@sdk-it/cli'],
      '@sdk-it/openapi': versions['@sdk-it/openapi'],
      // @sdk-it/openapi brings @sdk-it/hono, whose peer hono ^5.0.3 would put
      // the newest hono at the root for evlog, @hono/node-server and
      // @zukhruf/authentication beside the backend's exact pin: two copies
      // whose HonoRequest types never match (#7272).
      hono: dependencies?.['hono'] ?? versions.hono,
    },
  });

  await formatFiles(tree);
  return runTasksInSerial(initTask, () => installPackagesTask(tree));
}

/** No tsconfig of node-app includes the config files, so they get tsconfig.scripts.json (ADR 0022). */
function typeCheckScripts(
  tree: Tree,
  projectRoot: string,
  rootOffset: string,
): void {
  const path = `${projectRoot}/tsconfig.scripts.json`;
  if (tree.exists(path)) {
    updateJson(tree, path, (tsconfig: { include?: string[] }) => ({
      ...tsconfig,
      include: unique([...(tsconfig.include ?? []), ...clientScripts]),
    }));
  } else {
    writeJson(tree, path, scriptsTsconfig(rootOffset, clientScripts));
  }
  updateJson(
    tree,
    `${projectRoot}/tsconfig.json`,
    (tsconfig: { references?: { path: string }[] }) => {
      const references = tsconfig.references ?? [];
      const reference = './tsconfig.scripts.json';
      return references.some((entry) => entry.path === reference)
        ? tsconfig
        : { ...tsconfig, references: [...references, { path: reference }] };
    },
  );
}

function addWorkspace(tree: Tree, client: string): void {
  updateJson(tree, 'package.json', (packageJson: { workspaces?: string[] }) => {
    // A path, not a glob: npm matches workspace globs without `dot`, so
    // `apps/*/.sdk-it` never links the package.
    packageJson.workspaces = unique([
      ...(packageJson.workspaces ?? []),
      client,
    ]);
    return packageJson;
  });
}

function leaveOutOfProduction(tree: Tree): void {
  updateJson(tree, 'nx.json', (nxJson: NxJsonConfiguration) => {
    // sdk-it.config.ts imports the root CLI, and openapi.ts the root
    // @sdk-it/openapi. manifest/dependency-checks asks the app to declare what
    // a production file imports, and the image would install both.
    nxJson.namedInputs ??= {};
    const inputs = nxJson.namedInputs['production'] ?? ['default'];
    // Below those of init, so the list is the same before and after react-app,
    // which adds its own: e2e:upgrade compares it by position.
    const last = inputs.findLastIndex((input) => production.includes(input));
    nxJson.namedInputs['production'] = unique(
      inputs.toSpliced(
        last === -1 ? inputs.length : last + 1,
        0,
        '!{projectRoot}/sdk-it.config.{js,ts,mjs,mts}',
        '!{projectRoot}/openapi.ts',
      ),
    );
    return nxJson;
  });
}

function ignoreClient(tree: Tree): void {
  const gitignore = tree.read('.gitignore', 'utf-8') ?? '';
  const nextSection = '\n# Local configuration\n';
  if (!gitignore.includes('.sdk-it') && gitignore.includes(nextSection)) {
    tree.write(
      '.gitignore',
      gitignore.replace(
        nextSection,
        () => `\n${clientGitignore}${nextSection}`,
      ),
    );
  } else {
    addLines(tree, '.gitignore', clientGitignore);
  }
  if (!addBelow(tree, '.prettierignore', ['.sdk-it'], /^\*\.tsbuildinfo$/))
    addLines(tree, '.prettierignore', '.sdk-it\n');
  const byHand = ignoreClientOutput(tree);
  if (byHand.length > 0) {
    logger.warn(
      `No generator wrote .dockerignore, so it stays. Without these lines, the build context of an image has the generated client of this machine: ${byHand.join(', ')}.`,
    );
  }
}

/** Gives the health route of node-app the form that sdk-it reads. Returns whether the backend has that form. */
function documentHealthz(tree: Tree, projectRoot: string): boolean {
  const path = `${projectRoot}/src/routes/healthz.route.ts`;
  const route = tree.read(path, 'utf-8');
  if (route === documentedHealthzTs) return true;
  if (route === healthzRouteTs) {
    tree.write(path, documentedHealthzTs);
    return true;
  }
  logger.info(
    `${path} is not the one that node-app writes, so it stays. A route is in the client when it passes \`validate\` of @sdk-it/hono/runtime, from the package @sdk-it/hono ${versions['@sdk-it/hono']} in the dependencies of ${projectRoot}/package.json.`,
  );
  return false;
}
