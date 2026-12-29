import assert from 'node:assert/strict';

import { readJson } from '@nx/devkit';
import * as ts from 'typescript';

import { test } from '@zukhruf/parameterized-test';

import { zukhrufVersion } from '../../generators/versions.ts';
import { backendToday } from '../../testing/backend-today.ts';
import { fileContents, generatedFile } from '../../testing/generator-tree.ts';
import { replaceIn, replaceText } from '../../testing/replace-in.ts';
import stopBackendsWithShutdown from './stop-backends-with-shutdown.ts';

const name = 'stop-backends-with-shutdown';
const root = 'apps/backend';
const serverPath = `${root}/src/server.ts`;
const manifestPath = `${root}/package.json`;

const byHand =
  'By hand: stop it through Shutdown of @zukhruf/shutdown, as node-app writes src/server.ts now, and give its health check /api/healthz';
const movedStep = `${name}: ${serverPath} stops through Shutdown: a stop by SIGTERM exits 143 in a container, not 0, and a crash logs server.crashed and exits 1.`;
const installStep = `${name}: ${manifestPath} gets @zukhruf/shutdown in place of @godaddy/terminus. Run npm install: nx migrate reinstalls only when the dependencies of the root package.json change`;

/** The server.ts of factory on 2026-12-28. */
const factory = `#!/usr/bin/env tsx
// @nx-target-name: serve
import { pool, services, traces, zukhruf } from './startup.ts';

import { createTerminus } from '@godaddy/terminus';
import { serve } from '@hono/node-server';
import { log } from 'evlog';

import { flushLogs, logError } from './logging.ts';

const { default: createApp } = await import('./app.ts');
const app = await createApp({
  zukhruf,
  services,
  traces,
  allowedOrigins: process.env.ALLOWED_ORIGINS.split(',').map((origin) =>
    origin.trim(),
  ),
});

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
  // Founder apps keep running; a restarted api re-adopts them.
  async onSignal() {
    log.info({ event: 'server.shutdown.started' });
    try {
      await zukhruf[Symbol.asyncDispose]();
      await services.boss.stop({ timeout: 120_000 });
      await pool.end();
      await services.prisma.$disconnect();
    } finally {
      await flushLogs();
    }
  },
  useExit0: true,
});

process.on('uncaughtException', (error) => {
  logError({ event: 'server.uncaught-exception' }, error);
  process.kill(process.pid, 'SIGTERM');
});

process.on('unhandledRejection', (reason) => {
  logError({ event: 'server.unhandled-rejection' }, reason);
  process.kill(process.pid, 'SIGTERM');
});
`;

/** The server.ts of meddit on 2026-12-28. */
const meddit = `#!/usr/bin/env tsx
// @nx-target-name: serve
import { close } from './startup.ts';

import { createTerminus } from '@godaddy/terminus';
import { serve } from '@hono/node-server';
import { log } from 'evlog';

import { boss, pool } from './agent/postgres.ts';
import { agentPool } from './agent/record/pool.ts';
import runtime from './agent/run.ts';
import stack from './agent/stack.ts';
import app from './app.ts';
import { flushLogs } from './logging.ts';
import { mcpPool } from './mcp/pool.ts';
import mountHostRoutes from './routes/host-routes.ts';

const port = Number.parseInt(process.env.PORT ?? '3000', 10);
// HOST is required (env.ts). .env binds 127.0.0.1: the dual-stack wildcard
// leaves the IPv4 address free for a stray local server to capture proxy
// traffic. The image binds 0.0.0.0.
const hostname = process.env.HOST;

// The agent and its worker, which runs the turns this process admits:
// Zukhruf needs a long-running process. Without an error listener, a failed
// PgBoss poll or maintenance would throw.
boss.on('error', (error) => log.error({ event: 'pgboss.error', error }));
// Registered in open order, so SIGTERM closes the last opened first: the
// worker drains its turns before the host closes the storage that PgBoss and
// the pool serve. Every step runs even when one before it throws.
const resources = new AsyncDisposableStack();
resources.defer(close);
resources.defer(() => pool.end());
resources.defer(() => agentPool.end());
resources.defer(() => mcpPool.end());
await boss.start();
resources.defer(() => boss.stop());
const host = resources.use(await runtime.initialize(stack));
resources.use(await host.work());
mountHostRoutes(app, host);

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
    try {
      await resources.disposeAsync();
    } catch (error) {
      log.error({ event: 'server.shutdown.failed', error });
      throw error;
    } finally {
      await flushLogs();
    }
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

/** The number of the one line of a file that has `text`. */
function lineWith(content: string, text: string): number {
  const lines = content.split('\n');
  const at = lines.findIndex((line) => line.includes(text));
  assert.notEqual(at, -1, `a line has ${text}`);
  return at + 1;
}

function syntaxErrors(content: string): string[] {
  const { diagnostics = [] } = ts.transpileModule(content, {
    reportDiagnostics: true,
    compilerOptions: {
      target: ts.ScriptTarget.ESNext,
      module: ts.ModuleKind.ESNext,
    },
  });
  return diagnostics.map(({ messageText }) =>
    ts.flattenDiagnosticMessageText(messageText, '\n'),
  );
}

void test.each(
  [
    {
      host: 'factory',
      server: factory,
      // Its own code first, so that an error of it still ends the process.
      order: ['const app = await createApp(', 'new Shutdown()', 'const port ='],
      cleanup: `  // The cleanup of this server, as its onSignal had it.
  // Founder apps keep running; a restarted api re-adopts them.
  cleanup.defer(async () => {
    try {
      await zukhruf[Symbol.asyncDispose]();
      await services.boss.stop({ timeout: 120_000 });
      await pool.end();
      await services.prisma.$disconnect();
    } finally {
      await flushLogs();
    }
  });
`,
      crashLog: "logError({ event: 'server.crashed' }, cause);",
      notes: [],
    },
    {
      host: 'meddit',
      server: meddit,
      order: [
        'await boss.start();',
        'mountHostRoutes(app, host);',
        'new Shutdown()',
      ],
      cleanup: `  // The cleanup of this server, as its onSignal had it.
  cleanup.defer(async () => {
    try {
      await resources.disposeAsync();
    } catch (error) {
      log.error({ event: 'server.shutdown.failed', error });
      throw error;
    } finally {
      await flushLogs();
    }
  });
`,
      crashLog: "log.error({ event: 'server.crashed', error: cause });",
      notes: [],
    },
  ],
  ({ host, server, order, cleanup, crashLog, notes }) =>
    test(`the server.ts of ${host} keeps its own lines and its cleanup word for word, and stops through Shutdown`, async () => {
      const tree = await backendToday();
      tree.write(serverPath, server);

      const first = await stopBackendsWithShutdown(tree);
      const migrated = generatedFile(tree, serverPath);
      const second = await stopBackendsWithShutdown(tree);

      assert.deepEqual(syntaxErrors(migrated), []);
      assert.deepEqual(first.nextSteps, [
        [movedStep, ...notes].join(' '),
        installStep,
      ]);
      assert.ok(
        migrated.includes(`${cleanup}  const server = cleanup.use(\n`),
        migrated,
      );
      assert.ok(migrated.includes(crashLog), migrated);
      assert.deepEqual(
        order.toSorted((a, b) => migrated.indexOf(a) - migrated.indexOf(b)),
        order,
      );
      const ownLines = server
        .slice(0, server.indexOf('const server = serve('))
        .split('\n')
        .filter((line) => !line.includes('createTerminus'));
      const migratedLines = new Set(migrated.split('\n'));
      assert.deepEqual(
        ownLines.filter((line) => !migratedLines.has(line)),
        [],
      );
      assert.doesNotMatch(migrated, /terminus|crashed\.|useExit0/i);
      assert.equal(generatedFile(tree, serverPath), migrated);
      assert.deepEqual(second.nextSteps, []);
    }),
);

const uncaughtHandler =
  "process.on('uncaughtException', (error) => {\n  log.error({ event: 'server.uncaught-exception', error });\n";

void test.each(
  [
    {
      why: 'a timeout for terminus',
      edit: ['  useExit0: true,', '  timeout: 5_000,\n  useExit0: true,'],
      at: 'timeout: 5_000',
      says: 'gives terminus timeout in a form that node-app never wrote',
    },
    {
      why: 'a line of its own that uses the server',
      edit: [
        uncaughtHandler,
        `server.on('upgrade', upgrade);\n\n${uncaughtHandler}`,
      ],
      at: "server.on('upgrade'",
      says: 'uses server, in a line of its own',
    },
  ] as const,
  ({ why, edit, at, says }) =>
    test(`a server.ts with ${why} stays with its whole backend, and a next step names its line`, async () => {
      const tree = await backendToday();
      replaceIn(tree, 'src/server.ts', [edit]);
      const before = fileContents(tree);

      const { nextSteps } = await stopBackendsWithShutdown(tree);

      assert.deepEqual(fileContents(tree), before);
      const line = lineWith(before.get(serverPath) ?? '', at);
      assert.deepEqual(nextSteps, [
        `${name}: ${serverPath}:${line} ${says}, so it stays. ${byHand}`,
      ]);
    }),
);

test('a backend with no route /api/healthz keeps the /healthz of terminus, with a next step', async () => {
  const tree = await backendToday();
  tree.delete(`${root}/src/routes/healthz.route.ts`);
  const before = fileContents(tree);

  const { nextSteps } = await stopBackendsWithShutdown(tree);

  assert.deepEqual(fileContents(tree), before);
  const line = lineWith(before.get(serverPath) ?? '', '@godaddy/terminus');
  assert.deepEqual(nextSteps, [
    `${name}: ${serverPath}:${line} imports @godaddy/terminus, and ${root} has no src/routes/healthz.route.ts to answer /api/healthz in place of the /healthz of terminus, so it stays. ${byHand}`,
  ]);
});

test('a backend whose other file imports terminus keeps the dependency', async () => {
  const tree = await backendToday();
  const path = `${root}/src/admin.ts`;
  tree.write(path, "export { createTerminus } from '@godaddy/terminus';\n");

  const { nextSteps } = await stopBackendsWithShutdown(tree);

  const { dependencies } = readJson<{ dependencies: Record<string, string> }>(
    tree,
    manifestPath,
  );
  assert.equal(dependencies['@godaddy/terminus'], '4.12.1');
  assert.equal(dependencies['@zukhruf/shutdown'], zukhrufVersion);
  assert.deepEqual(nextSteps, [
    movedStep,
    installStep.replace(' in place of @godaddy/terminus', ''),
    `${name}: ${path}:1 imports @godaddy/terminus, and it is not the src/server.ts of a backend that node-app wrote, so it stays. ${byHand}`,
  ]);
});

test('a health check of its own that reads /healthz stays, and a next step names its line', async () => {
  const tree = await backendToday();
  const path = `${root}/Dockerfile`;
  replaceText(tree, path, '--interval=30s', '--interval=10s');
  const before = generatedFile(tree, path);

  const { nextSteps } = await stopBackendsWithShutdown(tree);

  assert.equal(generatedFile(tree, path), before);
  assert.deepEqual(nextSteps, [
    movedStep,
    installStep,
    `${name}: ${path}:${lineWith(before, 'terminus answers /healthz')} (and again at ${lineWith(before, 'CMD node -e')}) names /healthz, which ${root} no longer answers. Read /api/healthz there`,
  ]);
});
