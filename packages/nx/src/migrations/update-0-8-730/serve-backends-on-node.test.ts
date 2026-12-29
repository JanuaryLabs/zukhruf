import assert from 'node:assert/strict';
import { test } from 'node:test';

import { type PluginConfiguration, type Tree, writeJson } from '@nx/devkit';

import { backendToday } from '../../testing/backend-today.ts';
import { readManifest, readNxJson } from '../../testing/generated-json.ts';
import { changes } from '../../testing/generator-tree.ts';
import { removeOpentelemetry } from '../../testing/remove-opentelemetry.ts';
import serveBackendsOnNode from './serve-backends-on-node.ts';

const serverPath = 'apps/backend/src/server.ts';

/**
 * The plugins of nx.json as init and then node-app wrote them before 0.8.731:
 * literal, because an old workspace keeps its order when today's node-app
 * registers its plugin at another place (#10170).
 */
const pluginsOfOldNodeApp: PluginConfiguration[] = [
  {
    plugin: '@nx/js/typescript',
    options: {
      typecheck: { targetName: 'typecheck' },
      build: {
        targetName: 'build',
        configName: 'tsconfig.lib.json',
        buildDepsName: 'build-deps',
        watchDepsName: 'watch-deps',
      },
    },
  },
  { plugin: '@nx/eslint/plugin', options: { targetName: 'lint' } },
  '@zukhruf/nx/lint',
  '@zukhruf/nx/format',
  '@zukhruf/nx/test',
  '@zukhruf/nx/api-report',
  '@zukhruf/nx/dataset',
  '@nx/js/tsx',
];

/** A workspace as node-app wrote it before #9834: a tsx header, @nx/js/tsx and the root tsx. */
async function servedByTsx(): Promise<Tree> {
  const tree = await backendToday();
  removeOpentelemetry(tree);
  const server = tree.read(serverPath, 'utf-8') ?? '';
  tree.write(
    serverPath,
    server.replace('#!/usr/bin/env node\n', '#!/usr/bin/env tsx\n'),
  );
  writeJson(tree, 'nx.json', {
    ...readNxJson(tree),
    plugins: pluginsOfOldNodeApp,
  });
  const manifest = readManifest(tree, 'package.json');
  writeJson(tree, 'package.json', {
    ...manifest,
    devDependencies: { ...manifest.devDependencies, tsx: '4.23.16' },
  });
  return tree;
}

test('a second run, and a run on what node-app writes now, change nothing', async () => {
  const tree = await servedByTsx();
  await serveBackendsOnNode(tree);
  const migrated = changes(tree);
  const fresh = await backendToday();
  const freshBefore = changes(fresh);

  const { nextSteps: again } = await serveBackendsOnNode(tree);
  const { nextSteps: onFresh } = await serveBackendsOnNode(fresh);

  assert.deepEqual(changes(tree), migrated);
  assert.deepEqual(changes(fresh), freshBefore);
  assert.deepEqual([...again, ...onFresh], []);
});

test('a script that still runs tsx keeps @nx/js/tsx and the root tsx, named in a next step with its line', async () => {
  const tree = await servedByTsx();
  tree.write(
    'apps/backend/scripts/seed.ts',
    '#!/usr/bin/env tsx\nexport {};\n',
  );

  const { nextSteps } = await serveBackendsOnNode(tree);

  assert.ok(readNxJson(tree).plugins.includes('@nx/js/tsx'));
  assert.ok(readNxJson(tree).plugins.includes('@nx/js/node'));
  assert.equal(
    readManifest(tree, 'package.json').devDependencies.tsx,
    '4.23.16',
  );
  assert.deepEqual(nextSteps, [
    `serve-backends-on-node: ${serverPath} serves on node`,
    'serve-backends-on-node: apps/backend/scripts/seed.ts:1 runs tsx, so @nx/js/tsx and the root tsx stay; move it to node and run this migration again.',
  ]);
});
