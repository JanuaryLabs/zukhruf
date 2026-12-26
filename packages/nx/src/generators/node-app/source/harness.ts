import { preloadArguments } from '../start-command.ts';

/** The line of the harness above which a generator starts a service that the server needs. */
export const harnessServerMarker = `  const server = resources.use(\n`;

/** The line of the harness below which a generator adds a value that env.ts requires. */
export const harnessEnvMarker = `        HOST: '127.0.0.1',\n`;

/**
 * The harness of the black-box tests: they reach the app only over HTTP, as
 * tests/no-app-code-import and tests/no-backing-service-import of
 * @zukhruf/eslint ask. The prisma and auth generators add what they make
 * env.ts require.
 */
export const testingServerTs = `import { join } from 'node:path';

import { NodeCommand } from '@zukhruf/process';
import z from 'zod';

/** The log line of server.ts once it listens. */
const STARTED = /"event":"server\\.started"/;
const startedEvent = z.object({ port: z.number() });

/** Starts src/server.ts in a process of its own, on a free port of 127.0.0.1. */
export async function startServer({ signal }: { signal: AbortSignal }) {
  await using resources = new AsyncDisposableStack();
${harnessServerMarker}    await new NodeCommand("import './src/server.ts';", {
      name: 'server',
      cwd: join(import.meta.dirname, '../..'),
      nodeOptions: [
${preloadArguments('src', 'ts')
  .map((argument) => `        '${argument}',\n`)
  .join('')}      ],
      // The process gets only these values: no .env and no shell variable.
      env: {
        NODE_ENV: 'production',
        DEPLOYMENT_ENVIRONMENT: 'test',
        ALLOWED_ORIGINS: 'http://localhost',
        PORT: '0',
${harnessEnvMarker}      },
      clock: globalThis,
    }).start({ ready: { line: STARTED }, signal }),
  );
  const { port } = startedEvent.parse(JSON.parse(server.readyLine));
  const owned = resources.move();
  return {
    url: \`http://127.0.0.1:\${String(port)}\`,
    [Symbol.asyncDispose]: () => owned.disposeAsync(),
  };
}
`;
