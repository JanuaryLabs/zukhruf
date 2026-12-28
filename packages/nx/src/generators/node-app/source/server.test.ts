import assert from 'node:assert/strict';
import { test } from 'node:test';

import { generatorTree } from '../../../testing/generator-tree.ts';
import nodeAppGenerator from '../generator.ts';

test('the server binds HOST, which env.ts requires, with no default in code', async () => {
  const tree = generatorTree();

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  assert.match(
    tree.read('apps/backend/src/env.ts', 'utf-8') ?? '',
    /^ {2}HOST: z\.string\(\)\.min\(1\),$/m,
  );
  const server = tree.read('apps/backend/src/server.ts', 'utf-8') ?? '';
  assert.match(
    server,
    /serve\(\n {6}\{\n {8}fetch: app\.fetch,\n {8}port: Number\(process\.env\.PORT\),\n(?: {8}\/\/.*\n)+ {8}hostname: process\.env\.HOST,$/m,
  );
  assert.match(
    tree.read('apps/backend/.env', 'utf-8') ?? '',
    /^HOST=127\.0\.0\.1$/m,
  );
});
