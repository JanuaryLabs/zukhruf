import assert from 'node:assert/strict';
import { test } from 'node:test';

import { generatorTree } from '../../../testing/generator-tree.ts';
import nodeAppGenerator from '../generator.ts';

test('a crash ends the server through the drain of terminus and exits 1: each crash handler records it, and onShutdown throws it', async () => {
  const tree = generatorTree();

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  const server = tree.read('apps/backend/src/server.ts', 'utf-8') ?? '';
  assert.match(server, /^const crashed = new AbortController\(\);$/m);
  assert.match(
    server,
    /async onShutdown\(\) \{\n {4}crashed\.signal\.throwIfAborted\(\);\n {2}\},\n {2}useExit0: true,/,
  );
  assert.match(
    server,
    /process\.on\('uncaughtException', \(error\) => \{\n.*\n {2}crashed\.abort\(error\);\n {2}process\.kill\(process\.pid, 'SIGTERM'\);/,
  );
  assert.match(
    server,
    /process\.on\('unhandledRejection', \(reason\) => \{\n.*\n {2}crashed\.abort\(reason\);\n {2}process\.kill\(process\.pid, 'SIGTERM'\);/,
  );
});

test('a stop sends the last spans, and then the logs, so that the event of a failed export goes too', async () => {
  const tree = generatorTree();

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  assert.match(
    tree.read('apps/backend/src/server.ts', 'utf-8') ?? '',
    /async onSignal\(\) \{\n.*\n {4}\/\/.*\n {4}await shutdownTelemetry\(\);\n {4}await flushLogs\(\);\n {2}\},/,
  );
});

test('the server binds HOST, which env.ts requires, with no default in code', async () => {
  const tree = generatorTree();

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  assert.match(
    tree.read('apps/backend/src/env.ts', 'utf-8') ?? '',
    /^ {2}HOST: z\.string\(\)\.min\(1\),$/m,
  );
  const server = tree.read('apps/backend/src/server.ts', 'utf-8') ?? '';
  assert.match(server, /^const hostname = process\.env\.HOST;$/m);
  assert.match(server, /serve\(\{ fetch: app\.fetch, port, hostname \}/);
  assert.match(
    tree.read('apps/backend/.env', 'utf-8') ?? '',
    /^HOST=127\.0\.0\.1$/m,
  );
});
