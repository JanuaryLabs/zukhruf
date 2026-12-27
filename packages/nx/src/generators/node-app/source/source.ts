import type { Tree } from '@nx/devkit';

import type { App } from '../node-app.ts';
import { appTestTs } from './app-test.ts';
import { appTs } from './app.ts';
import { envExample } from './env-example.ts';
import { envTs } from './env.ts';
import { healthzRouteTs } from './healthz-route.ts';
import { instrumentationTs } from './instrumentation.ts';
import { loggingTs } from './logging.ts';
import { serverTs } from './server.ts';
import { testingStackPath, testingStackTs } from './stack.ts';
import { startupTs } from './startup.ts';

// Each template is a string in a .ts module, so tsc puts it in dist with no
// copy step (ADR 0009).
export function writeSource(tree: Tree, app: App): void {
  const { projectRoot, name, port } = app;
  tree.delete(`${projectRoot}/src/main.ts`);
  tree.delete(`${projectRoot}/src/assets/.gitkeep`);
  tree.write(`${projectRoot}/src/app.ts`, appTs);
  tree.write(`${projectRoot}/src/app.test.ts`, appTestTs(name));
  tree.write(testingStackPath(projectRoot), testingStackTs(app));
  tree.write(`${projectRoot}/src/env.ts`, envTs(port));
  tree.write(`${projectRoot}/src/instrumentation.ts`, instrumentationTs);
  tree.write(`${projectRoot}/src/logging.ts`, loggingTs(name));
  tree.write(`${projectRoot}/src/routes/healthz.route.ts`, healthzRouteTs);
  tree.write(`${projectRoot}/src/server.ts`, serverTs);
  tree.write(`${projectRoot}/src/startup.ts`, startupTs);
  tree.write(`${projectRoot}/.env.example`, envExample(port));
  if (!tree.exists(`${projectRoot}/.env`)) {
    tree.write(`${projectRoot}/.env`, envExample(port));
  }
}
