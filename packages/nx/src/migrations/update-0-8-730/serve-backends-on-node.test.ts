import assert from 'node:assert/strict';

import { type PluginConfiguration, type Tree, writeJson } from '@nx/devkit';

import { test } from '@zukhruf/parameterized-test';

import prismaGenerator from '../../generators/prisma/generator.ts';
import reactAppGenerator from '../../generators/react-app/generator.ts';
import { type Stack, backendToday } from '../../testing/backend-today.ts';
import { readManifest, readNxJson } from '../../testing/generated-json.ts';
import { changes, generatorTree } from '../../testing/generator-tree.ts';
import { removeOpentelemetry } from '../../testing/remove-opentelemetry.ts';
import startBackendsWithOpentelemetry from '../update-0-8-817/start-backends-with-opentelemetry.ts';
import sendBackendLogsOverOtlp from '../update-0-8-842/send-backend-logs-over-otlp.ts';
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

/** The generators that ran after node-app, and the plugins that they added to nx.json before 0.8.731. */
interface LaterGenerators {
  stack: Stack;
  plugins: PluginConfiguration[];
}

/** A workspace as node-app wrote it before #9834: a tsx header, @nx/js/tsx and the root tsx. */
async function servedByTsx(later?: LaterGenerators): Promise<Tree> {
  const tree = await backendToday(later?.stack);
  removeOpentelemetry(tree);
  const server = tree.read(serverPath, 'utf-8') ?? '';
  tree.write(
    serverPath,
    server.replace('#!/usr/bin/env node\n', '#!/usr/bin/env tsx\n'),
  );
  writeJson(tree, 'nx.json', {
    ...readNxJson(tree),
    plugins: [...pluginsOfOldNodeApp, ...(later?.plugins ?? [])],
  });
  const manifest = readManifest(tree, 'package.json');
  writeJson(tree, 'package.json', {
    ...manifest,
    devDependencies: { ...manifest.devDependencies, tsx: '4.23.16' },
  });
  return tree;
}

test('a backend that tsx served gets the server.ts, nx.json and root package.json that node-app writes now', async () => {
  const expected = await backendToday();
  const tree = await servedByTsx();

  const { nextSteps } = await serveBackendsOnNode(tree);
  // The migration of 0.8.817 then brings the OpenTelemetry start.
  await startBackendsWithOpentelemetry(tree);
  // That of 0.8.841 moves the log and the stop.
  await sendBackendLogsOverOtlp(tree);

  assert.equal(
    tree.read(serverPath, 'utf-8'),
    expected.read(serverPath, 'utf-8'),
  );
  assert.equal(
    tree.read('nx.json', 'utf-8'),
    expected.read('nx.json', 'utf-8'),
  );
  assert.deepEqual(
    readManifest(tree, 'package.json'),
    readManifest(expected, 'package.json'),
  );
  assert.deepEqual(nextSteps, [
    `serve-backends-on-node: ${serverPath} serves on node`,
  ]);
});

const webPlugins: PluginConfiguration[] = [
  {
    plugin: '@nx/vite/plugin',
    options: {
      buildTargetName: 'build',
      serveTargetName: 'serve',
      devTargetName: 'dev',
      previewTargetName: 'preview',
      serveStaticTargetName: 'serve-static',
      typecheckTargetName: 'typecheck',
      buildDepsTargetName: 'build-deps',
      watchDepsTargetName: 'watch-deps',
    },
  },
  {
    plugin: '@nx/vitest',
    options: {
      testTargetName: 'test',
      ciTargetName: 'test-ci',
      testMode: 'run',
    },
  },
];

test('nx.json gets @nx/js/node where @nx/js/tsx was, before the plugins of the generators that ran after node-app, as a fresh workspace has it (#10170)', async () => {
  const webAndDb: LaterGenerators = {
    stack: async (tree) => {
      await reactAppGenerator(tree, { directory: 'apps/web' });
      await prismaGenerator(tree, {
        directory: 'packages/db',
        backend: 'apps/backend',
      });
    },
    plugins: [...webPlugins, '@zukhruf/nx/prisma'],
  };
  const fresh = await backendToday(webAndDb.stack);
  const tree = await servedByTsx(webAndDb);

  await serveBackendsOnNode(tree);

  const { plugins } = readNxJson(tree);
  assert.deepEqual(plugins, [
    ...pluginsOfOldNodeApp.slice(0, -1),
    '@nx/js/node',
    ...webAndDb.plugins,
  ]);
  assert.deepEqual(plugins, readNxJson(fresh).plugins);
});

void test.each(
  [
    {
      list: 'the list of Meddit, where an older 0.8.561 put api-report last',
      before: [
        ...pluginsOfOldNodeApp.slice(0, 4),
        '@zukhruf/nx/opentofu',
        '@zukhruf/nx/test',
        '@nx/js/tsx',
        ...webPlugins,
        '@zukhruf/nx/prisma',
        '@zukhruf/nx/api-report',
      ],
      after: [
        ...pluginsOfOldNodeApp.slice(0, 4),
        '@zukhruf/nx/opentofu',
        '@zukhruf/nx/test',
        '@nx/js/node',
        ...webPlugins,
        '@zukhruf/nx/prisma',
        '@zukhruf/nx/api-report',
      ],
    },
    {
      list: 'the list of init, prisma, react-app and node-app',
      before: [
        ...pluginsOfOldNodeApp.slice(0, -1),
        '@zukhruf/nx/prisma',
        ...webPlugins,
        '@nx/js/tsx',
      ],
      after: [
        ...pluginsOfOldNodeApp.slice(0, -1),
        '@zukhruf/nx/prisma',
        ...webPlugins,
        '@nx/js/node',
      ],
    },
    {
      list: 'a list with no @nx/js/tsx',
      before: [...pluginsOfOldNodeApp.slice(0, -1), ...webPlugins],
      after: [
        ...pluginsOfOldNodeApp.slice(0, -1),
        ...webPlugins,
        '@nx/js/node',
      ],
    },
  ],
  ({ list, before, after }) =>
    test(`${list} gets @nx/js/node where @nx/js/tsx was, or last, and keeps its order (#10171)`, async () => {
      const tree = await servedByTsx();
      writeJson(tree, 'nx.json', { ...readNxJson(tree), plugins: before });

      await serveBackendsOnNode(tree);

      assert.deepEqual(readNxJson(tree).plugins, after);
    }),
);

test('a backend with src/instrumentation.ts imports it before the server', async () => {
  const tree = await servedByTsx();
  tree.write('apps/backend/src/instrumentation.ts', 'export {};\n');

  await serveBackendsOnNode(tree);

  assert.match(
    tree.read(serverPath, 'utf-8') ?? '',
    /^#!\/usr\/bin\/env -S node --import \.\/src\/instrumentation\.ts\n\/\/ @nx-target-name: serve\n/,
  );
});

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

test('a target command that runs tsx keeps the root tsx, named in a next step', async () => {
  const tree = await servedByTsx();
  const manifest = readManifest(tree, 'apps/backend/package.json');
  writeJson(tree, 'apps/backend/package.json', {
    ...manifest,
    nx: {
      ...manifest.nx,
      targets: {
        ...manifest.nx.targets,
        seed: { command: 'npx tsx scripts/seed.ts' },
      },
    },
  });

  const { nextSteps } = await serveBackendsOnNode(tree);

  assert.equal(
    readManifest(tree, 'package.json').devDependencies.tsx,
    '4.23.16',
  );
  assert.deepEqual(nextSteps.slice(1), [
    'serve-backends-on-node: apps/backend/package.json runs tsx, so @nx/js/tsx and the root tsx stay; move it to node and run this migration again.',
  ]);
});

test('a tsx header with arguments stays, named in a next step', async () => {
  const tree = await servedByTsx();
  const server = tree.read(serverPath, 'utf-8') ?? '';
  const changed = server.replace(
    '#!/usr/bin/env tsx\n',
    '#!/usr/bin/env -S tsx --tsconfig tsconfig.app.json\n',
  );
  tree.write(serverPath, changed);

  const { nextSteps } = await serveBackendsOnNode(tree);

  assert.equal(tree.read(serverPath, 'utf-8'), changed);
  assert.deepEqual(nextSteps, [
    `serve-backends-on-node: ${serverPath}:1 runs tsx with the arguments --tsconfig tsconfig.app.json, which node may not take, so it stays; serve it on node by hand, as node-app writes server.ts now.`,
    `serve-backends-on-node: ${serverPath}:1 runs tsx, so @nx/js/tsx and the root tsx stay; move it to node and run this migration again.`,
  ]);
});

test('a workspace with no backend of node-app changes nothing', async () => {
  const tree = generatorTree();
  writeJson(tree, 'nx.json', { plugins: ['@nx/js/tsx'] });
  tree.write('tools/run.ts', '#!/usr/bin/env tsx\nexport {};\n');
  const before = changes(tree);

  const { nextSteps } = await serveBackendsOnNode(tree);

  assert.deepEqual(changes(tree), before);
  assert.deepEqual(nextSteps, []);
});
