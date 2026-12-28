import { type Tree, formatFiles, joinPathFragments } from '@nx/devkit';

import {
  type AppDirectory,
  appDirectory,
} from '../../generators/app-directory.ts';
import { ComposeFileError } from '../../generators/compose.ts';
import { addEnvEntry, entryStart } from '../../generators/env-file.ts';
import {
  addTelemetry,
  collectorEndpoint,
  connectTelemetry,
} from '../../generators/node-app/image/telemetry.ts';
import { serveCommand } from '../../generators/node-app/project/package-json.ts';
import { collectorEntryWithUnset } from '../require-otlp-endpoint/written-before-required-endpoint.ts';
import { isServedInStack, nodeAppRoots } from '../workspace.ts';
import { collectorEntryBefore } from './written-before-telemetry.ts';

const name = 'add-local-telemetry';
const endpoint = 'OTEL_EXPORTER_OTLP_ENDPOINT';

/**
 * #11629, ADR 0043 decision 9: compose.yml gets the local telemetry, and each
 * backend whose serve runs in the stack sends its logs and spans there.
 */
export default async function addLocalTelemetry(
  tree: Tree,
): Promise<{ nextSteps: string[] }> {
  const nextSteps = moveBackends(tree).map((step) => `${name}: ${step}`);
  await formatFiles(tree);
  return { nextSteps };
}

function moveBackends(tree: Tree): string[] {
  const apps = nodeAppRoots(tree).map((root) => appDirectory(root));
  const { served = [], onHost = [] } = Object.groupBy(apps, (app) =>
    isServedInStack(tree, app) ? 'served' : 'onHost',
  );
  const steps = onHost.map(
    ({ projectRoot, name: service }) =>
      `serve of ${projectRoot} is not "${serveCommand(service)}", so the backend gets no local telemetry: a process of the host does not reach ${collectorEndpoint}. When serve runs in the stack, run npx nx g @zukhruf/nx:node-app ${projectRoot} and set ${endpoint}=${collectorEndpoint} in its .env`,
  );
  if (served.length === 0) return steps;
  try {
    steps.push(...addTelemetry(tree));
  } catch (error) {
    if (!(error instanceof ComposeFileError)) throw error;
    return [...steps, `no backend gets the local telemetry. ${error.message}`];
  }
  for (const app of served) {
    const byHand = connectTelemetry(tree, app);
    if (byHand === undefined) sendToCollector(tree, app);
    else
      steps.push(
        `${byHand}, and set ${endpoint}=${collectorEndpoint} in ${app.projectRoot}/.env.example and .env`,
      );
  }
  return steps;
}

/** Sets the endpoint in the env files that are there and have none. */
function sendToCollector(tree: Tree, { projectRoot }: AppDirectory): void {
  for (const file of ['.env.example', '.env']) {
    const path = joinPathFragments(projectRoot, file);
    const content = tree.read(path, 'utf-8');
    if (content === null || new RegExp(entryStart(endpoint), 'm').test(content))
      continue;
    const moved = content.replace(
      collectorEntryBefore,
      () => collectorEntryWithUnset,
    );
    if (moved === content) addEnvEntry(tree, path, endpoint, collectorEndpoint);
    else tree.write(path, moved);
  }
}
