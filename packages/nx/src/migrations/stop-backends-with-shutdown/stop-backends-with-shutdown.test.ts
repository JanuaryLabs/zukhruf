import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { type Tree, parseJson, readJson, updateJson } from '@nx/devkit';
import * as ts from 'typescript';

import { test } from '@zukhruf/parameterized-test';

import prismaGenerator from '../../generators/prisma/generator.ts';
import { zukhrufVersion } from '../../generators/versions.ts';
import {
  type Stack,
  backendAlone,
  backendToday,
  freshBackend,
} from '../../testing/backend-today.ts';
import { fileContents, generatedFile } from '../../testing/generator-tree.ts';
import { replaceIn, replaceText } from '../../testing/replace-in.ts';
import { restoreAddressConstants } from '../../testing/restore-address-constants.ts';
import { restoreDefaultPorts } from '../../testing/restore-default-ports.ts';
import stopBackendsWithShutdown from './stop-backends-with-shutdown.ts';

const name = 'stop-backends-with-shutdown';
const root = 'apps/backend';
const serverPath = `${root}/src/server.ts`;
const manifestPath = `${root}/package.json`;

const byHand =
  'By hand: stop it through Shutdown of @zukhruf/shutdown, as node-app writes src/server.ts now, and give its health check /api/healthz';
const movedStep = `${name}: ${serverPath} stops through Shutdown: a stop by SIGTERM exits 143 in a container, not 0, and a crash logs server.crashed and exits 1.`;
const installStep = `${name}: ${manifestPath} gets @zukhruf/shutdown in place of @godaddy/terminus. Run npm install: nx migrate reinstalls only when the dependencies of the root package.json change`;

const withPrisma: Stack = async (tree) => {
  await prismaGenerator(tree, { directory: 'packages/db', backend: root });
};

/** The crash workaround that the migration of 0.8.680 brought. */
const crashWorkaround = [
  [
    `// A crash ends the process through the drain of SIGTERM. useExit0 makes
// terminus exit 0 after the drain, which a supervisor reads as a clean stop,
// so onShutdown throws the crash and terminus exits 1. useExit0 stays: the
// image runs node as PID 1, which ignores a SIGTERM that terminus re-raises.
const crashed = new AbortController();

`,
    '',
  ],
  ['  async onShutdown() {\n    crashed.signal.throwIfAborted();\n  },\n', ''],
  ['  crashed.abort(error);\n', ''],
  ['  crashed.abort(reason);\n', ''],
] as const;

/** The workspace that today's generators write, with no drawn port and the server.ts of 0.8.867. */
async function fresh(stack: Stack): Promise<Tree> {
  const tree = await freshBackend(stack);
  restoreDefaultPorts(tree);
  restoreAddressConstants(tree);
  return tree;
}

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

/** The server.ts of semantic-layer on 2026-12-28. */
const semanticLayer = `#!/usr/bin/env -S node --import ./src/env.ts --import ./src/instrumentation.ts
// @nx-target-name: serve
import { opened } from './startup.ts';

import { SqlServerDatabase } from '@eltjs/sdk-microsoft-sql-server';
import { createTerminus } from '@godaddy/terminus';
import { serve } from '@hono/node-server';

import app from './app.ts';
import { shutdownTelemetry } from './instrumentation.ts';
import { flushLogs, log } from './logging.ts';
import { files } from './warehouse/connections/sharepoint.ts';
import { login } from './warehouse/destination.ts';
import { startWriter } from './warehouse/writer.ts';

const port = Number.parseInt(process.env.PORT, 10);
const hostname = process.env.HOST;

const resources = new AsyncDisposableStack();
resources.use(opened);
// Before the ELT writer, which must stop before the SharePoint files close.
resources.use(files);

const server = serve({ fetch: app.fetch, port, hostname }, (info) => {
  log.info({
    event: 'server.started',
    port: info.port,
    address: info.address,
  });
});

if ((process.env.BACKGROUND_JOBS_STOPPED ?? '') === '') {
  // Its own pool, so the lease's renewals never wait behind the store's queries.
  const lease = resources.use(new SqlServerDatabase(login).dataSource());
  const writer = resources.use(startWriter(lease));
  writer.ended.catch(async (error: unknown) => {
    log.error({ event: 'warehouse.writer.stopped', error });
    await shutdownTelemetry();
    await flushLogs();
    process.exit(1);
  });
}

// useExit0 makes terminus exit 0 even after a crash. onSignal throws the
// crash after the cleanup, so terminus exits 1.
const crashed = new AbortController();

createTerminus(server, {
  healthChecks: { '/healthz': async () => ({ status: 'ok' }) },
  signals: ['SIGINT'],
  async onSignal() {
    log.info({ event: 'server.shutdown.started' });
    // Beside the disposal: a collector that is down takes seconds, and Docker kills a stop after 10.
    const telemetry = shutdownTelemetry();
    try {
      await resources.disposeAsync();
    } catch (error) {
      log.error({ event: 'server.shutdown.failed', error });
      throw error;
    } finally {
      await telemetry;
      await flushLogs();
    }
    crashed.signal.throwIfAborted();
  },
  useExit0: true,
});

process.on('uncaughtException', (error) => {
  log.error({ event: 'server.uncaught-exception', error });
  crashed.abort(error);
  process.kill(process.pid, 'SIGTERM');
});

// Node raises an unhandled rejection as an uncaught exception only while no
// library listens for it, as the full Sentry SDK does.
process.on('unhandledRejection', (reason) => {
  log.error({ event: 'server.unhandled-rejection', error: reason });
  crashed.abort(reason);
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
    ['alone, with the crash workaround', backendAlone, []],
    ['alone, from before the crash workaround', backendAlone, crashWorkaround],
    ['with Prisma, with the crash workaround', withPrisma, []],
    [
      'with Prisma, from before the crash workaround',
      withPrisma,
      crashWorkaround,
    ],
  ] as const,
  ([label, stack, edits]) =>
    test(`a backend that node-app wrote, ${label}, becomes the one that it writes now, and a second run changes nothing`, async () => {
      const tree = await backendToday(stack);
      replaceIn(tree, 'src/server.ts', edits);
      const expected = await fresh(stack);

      const first = await stopBackendsWithShutdown(tree);
      const migrated = fileContents(tree);
      const second = await stopBackendsWithShutdown(tree);

      for (const file of ['src/server.ts', 'src/app.test.ts', 'Dockerfile'])
        assert.equal(
          migrated.get(`${root}/${file}`),
          generatedFile(expected, `${root}/${file}`),
        );
      assert.deepEqual(
        readJson<object>(tree, manifestPath),
        readJson<object>(expected, manifestPath),
      );
      assert.deepEqual(first.nextSteps, [movedStep, installStep]);
      assert.deepEqual(fileContents(tree), migrated);
      assert.deepEqual(second.nextSteps, []);
    }),
);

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
    {
      host: 'semantic-layer',
      server: semanticLayer,
      order: ['resources.use(files);', 'startWriter(lease)', 'new Shutdown()'],
      cleanup: `  // The cleanup of this server, as its onSignal had it.
  cleanup.defer(async () => {
    // Beside the disposal: a collector that is down takes seconds, and Docker kills a stop after 10.
    const telemetry = shutdownTelemetry();
    try {
      await resources.disposeAsync();
    } catch (error) {
      log.error({ event: 'server.shutdown.failed', error });
      throw error;
    } finally {
      await telemetry;
      await flushLogs();
    }
  });
`,
      crashLog: "log.error({ event: 'server.crashed', error: cause });",
      notes: [
        'What stood below serve(), at line 32 of the old file, now runs before the server listens.',
        'The lines that went took comments of yours with them, from lines 44, 45, 75, 76 of the old file.',
      ],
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
      why: 'a beforeShutdown',
      edit: [
        '  useExit0: true,',
        '  beforeShutdown: () => sleep(5_000),\n  useExit0: true,',
      ],
      at: 'beforeShutdown',
      says: 'gives terminus beforeShutdown in a form that node-app never wrote',
    },
    {
      why: 'a logger',
      edit: [
        '  useExit0: true,',
        '  logger: console.error,\n  useExit0: true,',
      ],
      at: 'logger: console.error',
      says: 'gives terminus logger in a form that node-app never wrote',
    },
    {
      why: 'a health check that does work',
      edit: [
        "async () => ({ status: 'ok' })",
        'async () => ({ status: await ping() })',
      ],
      at: 'await ping()',
      says: 'gives terminus healthChecks in a form that node-app never wrote',
    },
    {
      why: 'no useExit0',
      edit: ['  useExit0: true,\n', ''],
      at: 'createTerminus(server',
      says: 'gives terminus no useExit0',
    },
    {
      why: 'a second createTerminus',
      edit: [
        uncaughtHandler,
        `createTerminus(admin, { useExit0: true });\n\n${uncaughtHandler}`,
      ],
      at: 'createTerminus(admin',
      says: 'uses createTerminus more than once',
    },
    {
      why: 'a serve() of another form',
      edit: ['app.fetch, port, hostname }', 'app.fetch, port }'],
      at: 'const server = serve(',
      says: 'starts its server in another form',
    },
    {
      why: 'a crash handler that does more',
      edit: [uncaughtHandler, `${uncaughtHandler}  report(error);\n`],
      at: "process.on('uncaughtException'",
      says: "has a process.on('uncaughtException') handler of its own",
    },
    {
      why: 'a second crash handler',
      edit: [
        uncaughtHandler,
        `process.on('uncaughtException', report);\n\n${uncaughtHandler}`,
      ],
      at: "process.on('uncaughtException', (error)",
      says: "has a second process.on('uncaughtException')",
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
    {
      why: 'a cleanup of that name already',
      edit: [
        'const server = serve(',
        'const cleanup = 1;\n\nconst server = serve(',
      ],
      at: 'const cleanup = 1;',
      says: 'has a name that the new lines need, cleanup, in a line of its own',
    },
    {
      why: 'an onSignal that reads this',
      edit: ['    await flushLogs();', '    await this.flush();'],
      at: 'this.flush()',
      says: 'uses this in its onSignal',
    },
    {
      why: 'a crash that its onSignal reads',
      edit: ['    await flushLogs();', '    await flushLogs(crashed.signal);'],
      at: 'flushLogs(crashed.signal)',
      says: 'uses crashed, in a line of its own',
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

test('a file that imports terminus in a project with no node-app marker stays, and a next step names its line', async () => {
  const tree = await fresh(backendAlone);
  const path = 'apps/gateway/src/main.ts';
  const gateway =
    "import { createServer } from 'node:http';\n\nimport { createTerminus } from '@godaddy/terminus';\n\ncreateTerminus(createServer(), {});\n";
  tree.write('apps/gateway/package.json', '{ "name": "@acme/gateway" }\n');
  tree.write(path, gateway);
  const before = fileContents(tree);

  const { nextSteps } = await stopBackendsWithShutdown(tree);

  assert.deepEqual(fileContents(tree), before);
  assert.deepEqual(nextSteps, [
    `${name}: ${path}:3 imports @godaddy/terminus, and it is not the src/server.ts of a backend that node-app wrote, so it stays. ${byHand}`,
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

test('a @zukhruf/shutdown that the backend has already, below the pin, moves to the pin', async () => {
  const tree = await backendToday();
  updateJson(
    tree,
    manifestPath,
    (manifest: { dependencies: Record<string, string> }) => {
      manifest.dependencies['@zukhruf/shutdown'] = '0.0.1';
      return manifest;
    },
  );

  await stopBackendsWithShutdown(tree);

  const { dependencies } = readJson<{ dependencies: Record<string, string> }>(
    tree,
    manifestPath,
  );
  assert.equal(dependencies['@zukhruf/shutdown'], zukhrufVersion);
});

test('the test of the stop that node-app wrote expects the exit code 143', async () => {
  const tree = await backendToday();
  const path = `${root}/src/app.test.ts`;
  const stopTest = (code: number) => `import assert from 'node:assert/strict';
import { test } from 'node:test';

import { startServer } from './testing/stack.ts';

test('ends with exit code ${code} when it is stopped', async (t) => {
  await using server = await startServer(t);

  assert.equal(await server.stop(), ${code});
});
`;
  tree.write(path, stopTest(0));

  await stopBackendsWithShutdown(tree);

  assert.equal(generatedFile(tree, path), stopTest(143));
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

test('the check that node-app wrote moves under a comment of a person', async () => {
  const tree = await backendToday();
  const path = `${root}/Dockerfile`;
  replaceText(tree, path, '; terminus answers /healthz.', ', as I like it.');
  const before = generatedFile(tree, path);

  const { nextSteps } = await stopBackendsWithShutdown(tree);

  assert.equal(
    generatedFile(tree, path),
    before.replace("'/healthz'", "'/api/healthz'"),
  );
  assert.deepEqual(nextSteps, [movedStep, installStep]);
});

test('the migrations.json that nx migrate writes at the root, which holds the description of this migration, is not a next step', async () => {
  const tree = await backendToday();
  const { generators } = parseJson<{
    generators: Record<string, { description: string }>;
  }>(
    await readFile(
      join(import.meta.dirname, '../../../migrations.json'),
      'utf-8',
    ),
  );
  tree.write(
    'migrations.json',
    JSON.stringify({
      migrations: [{ package: '@zukhruf/nx', name, ...generators[name] }],
    }),
  );

  const { nextSteps } = await stopBackendsWithShutdown(tree);

  assert.deepEqual(nextSteps, [movedStep, installStep]);
});

test('each file that reads /healthz with no /api before it is a next step, and a document or a file that names the route of the app is not', async () => {
  const tree = await backendToday();
  tree.write(
    'infra/uptime.yml',
    'monitors:\n  - url: https://acme.test/api/healthz\n  - url: https://acme.test/healthz\n',
  );
  tree.write(
    'tools/wait.ts',
    "await fetch('http://127.0.0.1:3000/healthz');\n",
  );
  tree.write(
    'apps/web/src/client.ts',
    "await client.request('GET /healthz', {});\n",
  );
  tree.write('apps/web/openapi.json', '{ "paths": { "/healthz": {} } }\n');
  tree.write('docs/runbook.md', 'terminus answers `/healthz`.\n');

  const { nextSteps } = await stopBackendsWithShutdown(tree);

  assert.deepEqual(nextSteps, [
    movedStep,
    installStep,
    `${name}: infra/uptime.yml:3 names /healthz, which ${root} no longer answers. Read /api/healthz there`,
    `${name}: tools/wait.ts:1 names /healthz, which ${root} no longer answers. Read /api/healthz there`,
  ]);
});
