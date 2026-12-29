import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { Tree } from '@nx/devkit';

import nodeAppGenerator from '../../generators/node-app/generator.ts';
import { type Stack, backendAlone } from '../../testing/backend-today.ts';
import { generatedFile, generatorTree } from '../../testing/generator-tree.ts';
import { removeOpentelemetry } from '../../testing/remove-opentelemetry.ts';
import exit1AfterACrash from './exit-1-after-a-crash.ts';

const serverPath = 'apps/backend/src/server.ts';

/** src/server.ts as node-app wrote it before a crash exited 1. */
const serverTsBefore = `#!/usr/bin/env tsx
// @nx-target-name: serve
import './startup.ts';

import { createTerminus } from '@godaddy/terminus';
import { serve } from '@hono/node-server';

import app from './app.ts';
import { flushLogs, log } from './logging.ts';

const port = Number.parseInt(process.env.PORT ?? '3000', 10);
// HOST is required (env.ts). .env binds 127.0.0.1: the dual-stack wildcard
// leaves the IPv4 address free for a stray local server to capture proxy
// traffic. The image binds 0.0.0.0.
const hostname = process.env.HOST;

const server = serve({ fetch: app.fetch, port, hostname }, (info) => {
  log.info({
    event: 'server.started',
    port: info.port,
    address: info.address,
  });
});

// terminus answers /healthz before Hono sees the request and turns SIGTERM
// into a drained shutdown.
createTerminus(server, {
  healthChecks: { '/healthz': async () => ({ status: 'ok' }) },
  async onSignal() {
    log.info({ event: 'server.shutdown.started' });
    await flushLogs();
  },
  useExit0: true,
});

process.on('uncaughtException', (error) => {
  log.error({ event: 'server.uncaught-exception', error });
  process.kill(process.pid, 'SIGTERM');
});

process.on('unhandledRejection', (reason) => {
  log.error({ event: 'server.unhandled-rejection', error: reason });
  process.kill(process.pid, 'SIGTERM');
});
`;

/** The same file with the lines that prisma added then. */
const serverTsWithPrisma = serverTsBefore
  .replace("import './startup.ts';", "import { prisma } from './startup.ts';")
  .replace(
    "'server.shutdown.started' });\n",
    "'server.shutdown.started' });\n    await prisma.$disconnect();\n",
  );

/** A workspace whose server.ts node-app wrote before a crash exited 1. */
async function beforeTheCrashRecord(stack: Stack): Promise<Tree> {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  await stack(tree);
  const isWired = generatedFile(tree, serverPath).includes('$disconnect');
  removeOpentelemetry(tree);
  tree.write(serverPath, isWired ? serverTsWithPrisma : serverTsBefore);
  return tree;
}

test('a server.ts with an onShutdown of its own stays as it is, named in a next step with its line', async () => {
  const tree = await beforeTheCrashRecord(backendAlone);
  const own = serverTsBefore.replace(
    '  useExit0: true,',
    '  async onShutdown() {\n    await close();\n  },\n  useExit0: true,',
  );
  tree.write(serverPath, own);

  const { nextSteps } = await exit1AfterACrash(tree);

  assert.equal(tree.read(serverPath, 'utf-8'), own);
  assert.deepEqual(nextSteps, [
    `exit-1-after-a-crash: ${serverPath}:33 has an onShutdown of its own, so it stays; make a crash exit 1 by hand, as node-app writes server.ts now.`,
  ]);
});

test('a server.ts whose crash handler does not send SIGTERM to the process stays as it is, named in a next step', async () => {
  const tree = await beforeTheCrashRecord(backendAlone);
  const changed = serverTsBefore.replace(
    "  log.error({ event: 'server.unhandled-rejection', error: reason });\n  process.kill(process.pid, 'SIGTERM');",
    "  log.error({ event: 'server.unhandled-rejection', error: reason });\n  process.exit(1);",
  );
  tree.write(serverPath, changed);

  const { nextSteps } = await exit1AfterACrash(tree);

  assert.equal(tree.read(serverPath, 'utf-8'), changed);
  assert.deepEqual(nextSteps, [
    `exit-1-after-a-crash: ${serverPath}:41 has a process.on('unhandledRejection') handler that does not take one parameter and run process.kill(process.pid, 'SIGTERM') in its body, so it stays; make a crash exit 1 by hand, as node-app writes server.ts now.`,
  ]);
});
