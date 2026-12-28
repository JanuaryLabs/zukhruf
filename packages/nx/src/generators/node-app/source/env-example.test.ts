import assert from 'node:assert/strict';
import { test } from 'node:test';

import { readManifest } from '../../../testing/generated-json.ts';
import {
  generatedFile,
  generatorTree,
} from '../../../testing/generator-tree.ts';
import nodeAppGenerator from '../generator.ts';

test('the .env.example is the generator’s, and a .env that is there stays', async () => {
  const tree = generatorTree();
  tree.write('apps/backend/.env', 'PORT=1\n');

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  const example = tree.read('apps/backend/.env.example', 'utf-8') ?? '';
  assert.match(
    example,
    /^# Copy to `\.env` \(gitignored\)\. In `serve` the server gets this one file, by\n# compose\.yml\./,
  );
  assert.match(example, /^PORT=3000$/m);
  assert.match(example, /^HOST=127\.0\.0\.1$/m);
  assert.match(example, /^ALLOWED_ORIGINS=$/m);
  assert.match(example, /^LOG_PRETTY=true$/m);
  assert.match(example, /^# .+\nNODE_ENV=production$/m);
  assert.equal(tree.read('apps/backend/.env', 'utf-8'), 'PORT=1\n');
});

test('the example names the collector of the stack and the variable of its headers, also after a second run', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  const first = generatedFile(tree, 'apps/backend/.env.example');

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  assert.match(
    first,
    /^# .*, required\.\n# .+\nOTEL_EXPORTER_OTLP_ENDPOINT=http:\/\/telemetry-collector:4318$/m,
  );
  assert.doesNotMatch(first, /Unset sends/);
  assert.match(first, /^# OTEL_EXPORTER_OTLP_HEADERS=/m);
  assert.equal(generatedFile(tree, 'apps/backend/.env.example'), first);
});

test('a missing .env starts as the example', async () => {
  const tree = generatorTree();

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  assert.equal(
    tree.read('apps/backend/.env', 'utf-8'),
    tree.read('apps/backend/.env.example', 'utf-8'),
  );
});

test('the .env written from the example sets NODE_ENV=production, and the sdk target runs under production', async () => {
  const tree = generatorTree();

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  assert.match(
    tree.read('apps/backend/.env', 'utf-8') ?? '',
    /^NODE_ENV=production$/m,
  );
  assert.deepEqual(
    readManifest(tree, 'apps/backend/.sdk-it/package.json').nx.targets.sdk
      .options,
    { cwd: '{projectRoot}', env: { NODE_ENV: 'production' } },
  );
});
