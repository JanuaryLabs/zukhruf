import { preloadArguments } from '../start-command.ts';

/** The harness of node-app up to 0.8.846, which the migrations start-backends-with-opentelemetry and test-backends-in-stack read. */
export const testingServerTs = `import { join } from 'node:path';

import { NodeCommand } from '@zukhruf/process';
import z from 'zod';

/** The log line of server.ts once it listens. */
const STARTED = /"event":"server\\.started"/;
const startedEvent = z.object({ port: z.number() });

/** Starts src/server.ts in a process of its own, on a free port of 127.0.0.1. */
export async function startServer({ signal }: { signal: AbortSignal }) {
  await using resources = new AsyncDisposableStack();
  const server = resources.use(
    await new NodeCommand("import './src/server.ts';", {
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
        HOST: '127.0.0.1',
      },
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
