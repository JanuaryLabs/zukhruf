import assert from 'node:assert/strict';
import { test } from 'node:test';

import { readManifest } from '../../../testing/generated-json.ts';
import { generatorTree } from '../../../testing/generator-tree.ts';
import nodeAppGenerator from '../generator.ts';

test('the health route reports the commit of the image from BUILD_SHA', async () => {
  const tree = generatorTree();

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  assert.match(
    tree.read('apps/backend/src/env.ts', 'utf-8') ?? '',
    /BUILD_SHA: z\.string\(\)\.min\(1\)\.optional\(\),/,
  );
  assert.match(
    tree.read('apps/backend/src/routes/healthz.route.ts', 'utf-8') ?? '',
    /c\.json\(\{ status: 'ok', sha: process\.env\.BUILD_SHA \?\? null \}\)/,
  );
  assert.match(
    tree.read('apps/backend/src/app.test.ts', 'utf-8') ?? '',
    /\{ status: 'ok', sha: null \}/,
  );
  const dockerfile = tree.read('apps/backend/Dockerfile', 'utf-8') ?? '';
  const runtime = dockerfile.slice(
    dockerfile.indexOf('FROM node:lts-alpine AS runtime'),
  );
  assert.match(
    runtime,
    /^ENV NODE_ENV=production HOST=0\.0\.0\.0 PORT=3000 BUILD_SHA=\$BUILD_SHA$/m,
  );
  assert.equal(
    readManifest(tree, 'apps/backend/package.json').nx.targets['docker:build']
      .command,
    'docker build --file apps/backend/Dockerfile --build-arg BUILD_SHA=$(git rev-parse HEAD) --tag acme-backend .',
  );
});
