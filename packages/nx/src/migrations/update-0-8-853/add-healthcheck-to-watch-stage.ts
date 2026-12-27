import { type Tree, joinPathFragments } from '@nx/devkit';

import { appDirectory } from '../../generators/app-directory.ts';
import {
  ComposeFileError,
  asRecord,
  composePath,
  readComposeServices,
} from '../../generators/compose.ts';
import {
  builtDockerfile,
  pulledPart,
} from '../../generators/node-app/image/compose-service.ts';
import {
  baseStage,
  healthcheckLines,
} from '../../generators/node-app/server-build/build-stages.ts';
import {
  buildExecutor,
  serverBuilds,
} from '../../generators/node-app/server-build/server-builds.ts';
import { migrateBackends } from '../workspace.ts';
import {
  healthcheckBefore,
  manifestsBefore,
  runtimeBefore,
  stagesBefore,
} from './written-before-base.ts';

const name = 'add-healthcheck-to-watch-stage';

/**
 * #11683, ADR 0039: the stage that a laptop runs has the health check of the
 * image, so `docker compose up --wait` works. Both start from a stage `base`.
 */
export default async function addHealthcheckToWatchStage(
  tree: Tree,
): Promise<{ nextSteps: string[] }> {
  return migrateBackends(tree, name, (root) => moveDockerfile(tree, root));
}

function moveDockerfile(tree: Tree, root: string): string[] {
  // With --bundler=none a laptop runs the image itself.
  if (buildExecutor(tree, root) !== serverBuilds.esbuild.executor) return [];
  const path = joinPathFragments(root, 'Dockerfile');
  const dockerfile = tree.read(path, 'utf-8') ?? '';
  if (healthchecks(dockerfile).get('watch') !== false) return [];
  const moved = withBase(dockerfile);
  if (moved === undefined)
    return [
      `${path} is not the one node-app wrote, so it stays, and its stage watch has no health check, which docker compose up --wait ${appDirectory(root).name} needs on a laptop. By hand: give the stage watch the HEALTHCHECK of your last stage. node-app wrote it as\n${healthcheckLines.trimEnd()}`,
    ];
  tree.write(path, moved);
  const services = servicesWithNewCheck(tree, root, path);
  if (services.length === 0) return [];
  return [
    `these services of ${composePath} build a stage of ${path} that now has the health check of the app, so give each one that is no server healthcheck: { disable: true }: ${services.join(', ')}`,
  ];
}

/** The services of a person that build a stage of the Dockerfile other than the image, and that say nothing of its check. */
function servicesWithNewCheck(
  tree: Tree,
  root: string,
  path: string,
): string[] {
  let services: Record<string, unknown>;
  try {
    services = readComposeServices(tree);
  } catch (error) {
    if (!(error instanceof ComposeFileError)) throw error;
    return [];
  }
  const { name } = appDirectory(root);
  const own = new Set([name, `${name}-build`, pulledPart(name)]);
  return Object.keys(services).filter((service) => {
    if (own.has(service) || builtDockerfile(services, service) !== path)
      return false;
    const {
      build,
      extends: base,
      healthcheck,
    } = asRecord(services[service]) ?? {};
    const { test, disable } = asRecord(healthcheck) ?? {};
    if (test !== undefined || disable !== undefined) return false;
    const part = asRecord(services[String(asRecord(base)?.['service'])]);
    const target = asRecord(build ?? part?.['build'])?.['target'];
    // The image had the check before.
    return target !== undefined && target !== 'runtime';
  });
}

/** The Dockerfile of today. Undefined when a part that moves is not the one of node-app. */
function withBase(dockerfile: string): string | undefined {
  const stages = healthchecks(dockerfile).keys();
  if (!stages.every((stage) => stagesBefore.has(stage))) return undefined;
  const parts = [healthcheckBefore, manifestsBefore, runtimeBefore];
  if (!parts.every((part) => dockerfile.includes(part))) return undefined;
  const [aboveCheck = ''] = dockerfile.split(healthcheckBefore);
  // A line of a person above the check would be left above CMD.
  if (!/\nEXPOSE \d+\n$/.test(aboveCheck)) return undefined;
  const moved = dockerfile
    // First, because the stage base has the same lines.
    .replace(healthcheckBefore, '')
    .replace(
      manifestsBefore,
      () => `\n\n${baseStage}\nFROM base AS manifests\n`,
    )
    .replace(runtimeBefore, '\nFROM base AS runtime\n');
  const after = healthchecks(moved);
  return after.get('watch') === true && after.get('runtime') === true
    ? moved
    : undefined;
}

/** Whether each stage has a health check, its own or the one of the stage that it starts from. A stage with no name is ''. */
function healthchecks(dockerfile: string): Map<string, boolean> {
  const stages = new Map<string, boolean>();
  for (const text of dockerfile.split(/^(?=FROM\s)/im)) {
    const [head, from = '', stage = ''] =
      /^FROM\s+(?:--\S+\s+)*(\S+)(?:\s+AS\s+(\S+))?/i.exec(text) ?? [];
    if (head === undefined) continue;
    stages.set(
      stage.toLowerCase(),
      stages.get(from.toLowerCase()) === true ||
        /^\s*HEALTHCHECK\s/im.test(text),
    );
  }
  return stages;
}
