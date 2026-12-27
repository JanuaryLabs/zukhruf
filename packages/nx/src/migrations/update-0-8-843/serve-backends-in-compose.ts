import { isDeepStrictEqual } from 'node:util';

import {
  type Tree,
  formatFiles,
  joinPathFragments,
  readJson,
} from '@nx/devkit';

import { appDirectory, projectNameOf } from '../../generators/app-directory.ts';
import {
  ComposeFileError,
  type ServiceKeys,
  composeEntries,
  composePath,
  moveComposeService,
} from '../../generators/compose.ts';
import { buildDepsTarget } from '../../generators/node-app/client/sdk-it.ts';
import {
  appService,
  buildsApp,
} from '../../generators/node-app/image/compose-service.ts';
import { addStackSwitches } from '../../generators/node-app/image/stack-switches.ts';
import { type App, declaredPort } from '../../generators/node-app/node-app.ts';
import {
  type ProjectPackageJson,
  serveCommand,
} from '../../generators/node-app/project/package-json.ts';
import {
  buildShaLines,
  header,
  watchStages,
} from '../../generators/node-app/server-build/build-stages.ts';
import {
  buildExecutor,
  serverBuilds,
} from '../../generators/node-app/server-build/server-builds.ts';
import { envComments } from '../../generators/node-app/source/env-example.ts';
import { uiComment, uiMountComment } from '../../generators/pair/files.ts';
import { part } from '../update-0-8-817/start-backends-with-opentelemetry.ts';
import { nodeAppRoots, updateJsonIfChanged } from '../workspace.ts';
import {
  buildLineBefore,
  buildShaLinesBefore,
  dockerTargets,
  envCommentsBefore,
  hostServeEnv,
  logsProtocolLines,
  otlpProtocolLines,
  serviceBeforeWatch,
  uiCommentBefore,
} from './written-before-watch.ts';

const name = 'serve-backends-in-compose';

type ServiceApp = Pick<App, 'projectRoot' | 'name' | 'projectName' | 'port'>;
type Targets = NonNullable<NonNullable<ProjectPackageJson['nx']>['targets']>;

/**
 * #11645, ADR 0043 decisions 8 and 13: serve of a backend runs the app in the
 * stack, under Compose watch, and the docker targets go (#11581).
 */
export default async function serveBackendsInCompose(
  tree: Tree,
): Promise<{ nextSteps: string[] }> {
  const nextSteps = nodeAppRoots(tree)
    .flatMap((root) => {
      shortenUiComment(tree, root);
      addLogsProtocol(tree, root);
      return [...moveServe(tree, root), ...removeDockerTargets(tree, root)];
    })
    .map((step) => `${name}: ${step}`);
  await formatFiles(tree);
  return { nextSteps };
}

function moveServe(tree: Tree, root: string): string[] {
  const directory = appDirectory(root);
  const path = joinPathFragments(root, 'package.json');
  const manifest = readJson<ProjectPackageJson>(tree, path);
  const { serve } = manifest.nx?.targets ?? {};
  const command = serveCommand(directory.name);
  if (serve?.command === command) return [];

  const port = declaredPort(tree, root);
  const executor = buildExecutor(tree, root);
  const serverBuild = Object.values(serverBuilds).find(
    (known) => known.executor === executor,
  );
  const stays = (why: string, services = '') => [
    `${root} ${why}, so its serve stays on the host. By hand: give ${composePath} the services of a new node-app${services}, the root .env the switches, and serve the command "${command}"`,
  ];
  if (port === undefined)
    return stays('has no line PORT=<number> in .env.example');
  if (serverBuild === undefined)
    return stays('has a build target that node-app did not write');

  const app: ServiceApp = {
    ...directory,
    projectName: projectNameOf(tree, root),
    port,
  };
  const keys = appService(app, serverBuild);
  const services = `, ${JSON.stringify(composeEntries(app.name, keys))}`;
  if (serve === undefined) return stays('has no serve target', services);
  if (!isHostServe(serve))
    return stays('has a serve target of its own', services);

  const { watchStage } = serverBuild;
  const dockerfilePath = joinPathFragments(root, 'Dockerfile');
  const dockerfile = tree.read(dockerfilePath, 'utf-8') ?? '';
  const watched =
    watchStage.name === 'runtime'
      ? dockerfile
      : withWatchStage(dockerfile, app.projectName);
  if (watched === undefined)
    return stays(
      `has a Dockerfile with no stage ${watchStage.name}, and its stage build is not the one node-app wrote (npx nx g @zukhruf/nx:node-app ${root} writes the file again)`,
      services,
    );
  if (!moveService(tree, app, keys))
    return stays(
      `has no service ${app.name} in ${composePath} that is the one node-app wrote`,
      services,
    );
  if (watched !== dockerfile) tree.write(dockerfilePath, watched);
  addStackSwitches(tree, app);
  replaceEnvComments(tree, root);
  updateJsonIfChanged(tree, path, manifest, (own) => {
    // The image builds the dependencies that ^build built.
    const dependsOn = serve.dependsOn?.filter((entry) => entry !== '^build');
    setTargets(own, (targets) => ({
      ...targets,
      // The stage watch runs it. A backend with no generated client can lack it.
      'build-deps': targets['build-deps'] ?? buildDepsTarget,
      serve: {
        command,
        ...(dependsOn === undefined || dependsOn.length === 0
          ? {}
          : { dependsOn }),
      },
    }));
  });
  return [];
}

/** The Dockerfile of --bundler=esbuild, whose stage `build` is split before the build for the stage of a laptop. Undefined when it has no such stage. */
function withWatchStage(
  dockerfile: string,
  projectName: string,
): string | undefined {
  const stages = watchStages(projectName);
  if (dockerfile.includes(stages)) return dockerfile;
  if (/ AS (?:source|watch)$/im.test(dockerfile)) return undefined;
  const split = dockerfile.replace(
    // An ARG does not reach a later stage, so a stage with one is not split.
    /( AS )build(\n(?:(?!FROM |ARG ).*\n)*?)(?=RUN NODE_ENV=production npx nx run-many --targets build )/,
    (_, as: string, source: string) => `${as}source${source}${stages}`,
  );
  return split === dockerfile ? undefined : split;
}

function replaceEnvComments(tree: Tree, root: string): void {
  for (const file of ['.env.example', '.env']) {
    const path = joinPathFragments(root, file);
    const content = tree.read(path, 'utf-8');
    if (content === null) continue;
    const moved = envCommentsBefore.reduce(
      (text, before, index) =>
        text.replace(before, () => envComments[index] ?? ''),
      content,
    );
    if (moved !== content) tree.write(path, moved);
  }
}

/** evlog reads the variable of the logs before the one of all signals, and sends no log over grpc. */
function addLogsProtocol(tree: Tree, root: string): void {
  const path = joinPathFragments(root, 'src/env.ts');
  const content = tree.read(path, 'utf-8') ?? '';
  if (content.includes('OTEL_EXPORTER_OTLP_LOGS_PROTOCOL')) return;
  const moved = content.replace(
    otlpProtocolLines,
    () => `${otlpProtocolLines}${logsProtocolLines}`,
  );
  if (moved !== content) tree.write(path, moved);
}

/** With --bundler=none, serve has the UI route too. */
function shortenUiComment(tree: Tree, root: string): void {
  const path = joinPathFragments(root, 'src/app.ts');
  const content = tree.read(path, 'utf-8') ?? '';
  const moved = content.replace(
    `${uiMountComment}${uiCommentBefore}`,
    () => uiComment,
  );
  if (moved !== content) tree.write(path, moved);
}

/** Whether the target has nothing but what node-app and prisma wrote, while @nx/js/node inferred its command. */
function isHostServe(
  serve: NonNullable<Targets['serve']>,
): serve is { dependsOn?: string[] } {
  const { dependsOn = [], options = {}, ...others } = serve;
  const { env = {}, ...otherOptions } = options;
  return (
    isDeepStrictEqual([others, otherOptions], [{}, {}]) &&
    dependsOn.every((entry) => ['^build', '^up'].includes(entry)) &&
    Object.entries(env).every(([key, value]) => hostServeEnv[key] === value)
  );
}

function moveService(tree: Tree, app: ServiceApp, keys: ServiceKeys): boolean {
  try {
    return moveComposeService(
      tree,
      { name: app.name, ...keys },
      serviceBeforeWatch(app),
    );
  } catch (error) {
    if (!(error instanceof ComposeFileError)) throw error;
    return false;
  }
}

/** Removes the docker targets that are still the ones of node-app, and their names from the Dockerfile, when a service builds the image in their place. */
function removeDockerTargets(tree: Tree, root: string): string[] {
  const path = joinPathFragments(root, 'package.json');
  const manifest = readJson<ProjectPackageJson>(tree, path);
  const targets = manifest.nx?.targets ?? {};
  const projectName = projectNameOf(tree, root);
  const port = declaredPort(tree, root) ?? 3000;
  const present = Object.entries(
    dockerTargets({ projectRoot: root, projectName, port }),
  ).filter(([target]) => targets[target] !== undefined);
  const names = present.map(([target]) => target);
  if (!builtByStack(tree, root)) {
    if (names.length === 0) return [];
    return [
      `${path} keeps ${names.join(' and ')}, because no service ${appDirectory(root).name} of ${composePath} builds ${root}/Dockerfile. Remove them when one does`,
    ];
  }
  const changed = present
    .filter(([target, before]) => !isDeepStrictEqual(targets[target], before))
    .map(([target]) => target);
  const removed = names.filter((target) => !changed.includes(target));
  updateJsonIfChanged(tree, path, manifest, (moved) => {
    setTargets(moved, (all) =>
      Object.fromEntries(
        Object.entries(all).filter(([target]) => !removed.includes(target)),
      ),
    );
  });

  const dockerfilePath = joinPathFragments(root, 'Dockerfile');
  const dockerfile = tree.read(dockerfilePath, 'utf-8');
  if (dockerfile !== null && !changed.includes('docker:build')) {
    const moved = dockerfile
      .replace(buildLineBefore(projectName), () =>
        part(header(root), '# Build from', '\n'),
      )
      .replace(buildShaLinesBefore, () => buildShaLines);
    if (moved !== dockerfile) tree.write(dockerfilePath, moved);
  }
  return changed.map(
    (target) =>
      `the target ${target} of ${path} is not the one node-app wrote, so it stays. docker compose builds and starts the image: remove the target when nothing else needs it`,
  );
}

function builtByStack(tree: Tree, root: string): boolean {
  try {
    return buildsApp(tree, appDirectory(root));
  } catch (error) {
    if (!(error instanceof ComposeFileError)) throw error;
    return false;
  }
}

function setTargets(
  manifest: ProjectPackageJson,
  update: (targets: Targets) => Targets,
): void {
  manifest.nx = {
    ...manifest.nx,
    targets: update({ ...manifest.nx?.targets }),
  };
}
