import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';

import { TemporaryFiles } from '@zukhruf/fs';
import { Command } from '@zukhruf/process';

import { generatorTree } from '../../../testing/generator-tree.ts';
import { linkPackages } from '../../../testing/link-packages.ts';
import nodeAppGenerator from '../generator.ts';

// The tests that node-app writes, run on disk against the server that it writes.
// zukhruf does not install @godaddy/terminus, so a stand-in with no health
// check and no drain takes its place: a SIGTERM then ends the server at once.
test('the tests of a new app pass against its server on a free port, and the server gets no variable of the test process', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  const files: Record<string, string> = {
    'node_modules/@godaddy/terminus/package.json':
      '{ "name": "@godaddy/terminus", "type": "module", "exports": "./index.js" }',
    'node_modules/@godaddy/terminus/index.js':
      'export function createTerminus() {}\n',
  };
  for (const { type, path, content } of tree.listChanges()) {
    if (type !== 'DELETE' && path.startsWith('apps/backend/')) {
      files[path] = content?.toString() ?? '';
    }
  }
  await using folder = await new TemporaryFiles().directory('zukhruf-nx-', {
    files,
  });
  await linkPackages(folder.path, [
    '@hono/node-server',
    '@sdk-it/hono',
    '@zukhruf/evlog',
    '@zukhruf/process',
    'evlog',
    'hono',
    'zod',
  ]);

  const run = await new Command(
    process.execPath,
    ['--test', '--test-reporter=tap', 'src/app.test.ts'],
    {
      // Nx loads the .env of the project into its test target. The build sha
      // would fail the health check, and the host would stop the server.
      env: { BUILD_SHA: 'c0ffee', HOST: 'not-a-host', PORT: '3000' },
      clock: globalThis,
      cwd: join(folder.path, 'apps/backend'),
    },
  ).run();

  assert.equal(run.exitCode, 0, `${run.stdout}\n${run.stderr}`);
  assert.match(run.stdout, /^# pass 2$/m);
});
