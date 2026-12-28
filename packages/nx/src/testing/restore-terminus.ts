import { type Tree, updateJson } from '@nx/devkit';

import { healthcheckLines } from '../generators/node-app/server-build/build-stages.ts';
import {
  cleanupStack,
  prismaCleanup,
} from '../generators/node-app/source/server.ts';
import {
  crashRecord,
  onShutdownOption,
} from '../migrations/update-0-8-680/written-before-shutdown.ts';
import { stopWithSpansFirst } from '../migrations/update-0-8-842/written-before-shutdown.ts';
import { healthcheckBefore } from '../migrations/update-0-8-853/written-before-base.ts';
import { generatedFile } from './generator-tree.ts';
import { replaceText } from './replace-in.ts';
import { restoreAddressConstants } from './restore-address-constants.ts';

/** The end of server.ts, from the start of the server on. */
const serveAndStop = (
  disconnect: string,
) => `const server = serve({ fetch: app.fetch, port, hostname }, (info) => {
  log.info({
    event: 'server.started',
    port: info.port,
    address: info.address,
  });
});

${crashRecord}
// terminus answers /healthz before Hono sees the request and turns SIGTERM
// into a drained shutdown.
createTerminus(server, {
  healthChecks: { '/healthz': async () => ({ status: 'ok' }) },
  async onSignal() {
    log.info({ event: 'server.shutdown.started' });
${disconnect}${stopWithSpansFirst}  },
  ${onShutdownOption}  useExit0: true,
});

process.on('uncaughtException', (error) => {
  log.error({ event: 'server.uncaught-exception', error });
  crashed.abort(error);
  process.kill(process.pid, 'SIGTERM');
});

process.on('unhandledRejection', (reason) => {
  log.error({ event: 'server.unhandled-rejection', error: reason });
  crashed.abort(reason);
  process.kill(process.pid, 'SIGTERM');
});
`;

/**
 * Brings the backend that today's node-app wrote in `apps/backend` back to the
 * one of 0.8.858, which stopped through terminus, with the line that prisma
 * added there. A backend that has terminus already stays.
 */
export function restoreTerminus(tree: Tree): void {
  restoreAddressConstants(tree);
  const root = 'apps/backend';
  const path = `${root}/src/server.ts`;
  const server = generatedFile(tree, path);
  if (server.includes('createTerminus')) return;
  const start = server.indexOf(`try {\n${cleanupStack}`);
  if (start === -1) throw new Error(`${path} has no cleanup stack`);
  tree.write(
    path,
    server.slice(0, start) +
      serveAndStop(
        server.includes(prismaCleanup)
          ? '    await prisma.$disconnect();\n'
          : '',
      ),
  );
  replaceText(
    tree,
    path,
    `import { once } from 'node:events';
import { Server } from 'node:http';

import { serve } from '@hono/node-server';
import { Shutdown, TerminationSignalReceived } from '@zukhruf/shutdown';
`,
    `import { createTerminus } from '@godaddy/terminus';
import { serve } from '@hono/node-server';
`,
  );
  replaceText(
    tree,
    path,
    `// A const: its scope never ends, so the process ends by its cause, a
// termination signal or a crash.
const shutdown = new Shutdown();

`,
    '',
  );
  replaceText(tree, `${root}/Dockerfile`, healthcheckLines, healthcheckBefore);
  // The app.test.ts of 0.8.846, which has no test of the stop, stays.
  const testPath = `${root}/src/app.test.ts`;
  tree.write(
    testPath,
    generatedFile(tree, testPath)
      .replace(
        'exit code 143 when it is stopped',
        'exit code 0 when it is stopped',
      )
      .replace('server.stop(), 143)', 'server.stop(), 0)'),
  );
  updateJson(
    tree,
    `${root}/package.json`,
    (manifest: { dependencies: Record<string, string> }) => {
      delete manifest.dependencies['@zukhruf/shutdown'];
      manifest.dependencies = {
        '@godaddy/terminus': '4.12.1',
        ...manifest.dependencies,
      };
      return manifest;
    },
  );
}
