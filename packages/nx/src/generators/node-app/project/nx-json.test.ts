import assert from 'node:assert/strict';
import { test } from 'node:test';

import { type NxJsonConfiguration, readJson, writeJson } from '@nx/devkit';

import { readManifest, readNxJson } from '../../../testing/generated-json.ts';
import {
  generatorTree,
  rootPackageNames,
} from '../../../testing/generator-tree.ts';
import nodeAppGenerator from '../generator.ts';

test('the portless target starts the proxy unprivileged on HTTPS, with no TLD', async () => {
  const tree = generatorTree();

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  assert.deepEqual(readNxJson(tree).targetDefaults.portless, {
    options: { env: { PORTLESS_UNPRIVILEGED: '1', PORTLESS_HTTPS: '1' } },
  });
});

test('a portless proxy env that is there keeps its values', async () => {
  const tree = generatorTree();
  writeJson(tree, 'nx.json', {
    targetDefaults: {
      portless: {
        options: {
          env: {
            PORTLESS_TLD: 'dev.example.com,localhost',
            PORTLESS_HTTPS: '0',
          },
        },
      },
    },
  });

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  assert.deepEqual(readNxJson(tree).targetDefaults.portless.options.env, {
    PORTLESS_TLD: 'dev.example.com,localhost',
    PORTLESS_HTTPS: '0',
    PORTLESS_UNPRIVILEGED: '1',
  });
});

test('a generator default that is there keeps its value and its place', async () => {
  const tree = generatorTree();
  writeJson(tree, 'nx.json', {
    generators: {
      '@nx/node': { application: { docker: true, linter: 'none' } },
    },
  });

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  const options = Object.entries(
    readNxJson(tree).generators['@nx/node'].application,
  );
  assert.deepEqual(options.slice(0, 2), [
    ['docker', true],
    ['linter', 'none'],
  ]);
});

test('serve runs on Node: nx.json registers @nx/js/node in place of @nx/js/tsx, and the root installs no tsx (#9834)', async () => {
  const tree = generatorTree();

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  const plugins = readJson<NxJsonConfiguration>(tree, 'nx.json').plugins ?? [];
  const names = plugins.map((entry) =>
    typeof entry === 'string' ? entry : entry.plugin,
  );
  assert.ok(names.includes('@nx/js/node'), names.join(', '));
  assert.ok(!names.includes('@nx/js/tsx'), names.join(', '));
  assert.ok(!rootPackageNames(tree).includes('tsx'));
});

test('a @nx/js/tsx entry and a tsx that were there stay, and @nx/js/node joins them', async () => {
  const tree = generatorTree();
  writeJson(tree, 'nx.json', {
    ...readJson<NxJsonConfiguration>(tree, 'nx.json'),
    plugins: ['@nx/js/tsx'],
  });
  writeJson(tree, 'package.json', {
    ...readManifest(tree, 'package.json'),
    devDependencies: { tsx: '4.23.16' },
  });

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  const plugins = readJson<NxJsonConfiguration>(tree, 'nx.json').plugins ?? [];
  assert.ok(plugins.includes('@nx/js/tsx'));
  assert.ok(plugins.includes('@nx/js/node'));
  assert.equal(
    readManifest(tree, 'package.json').devDependencies.tsx,
    '4.23.16',
  );
});
