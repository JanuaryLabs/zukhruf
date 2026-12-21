import assert from 'node:assert/strict';
import { test } from 'node:test';

import { type Tree, readJson, updateJson } from '@nx/devkit';

import authGenerator from '../../generators/auth/generator.ts';
import { deploymentEnvironmentEntry } from '../../generators/node-app/files.ts';
import nodeAppGenerator from '../../generators/node-app/generator.ts';
import pairGenerator from '../../generators/pair/generator.ts';
import prismaGenerator from '../../generators/prisma/generator.ts';
import reactAppGenerator from '../../generators/react-app/generator.ts';
import { changes, generatorTree } from '../../testing/generator-tree.ts';
import { captureLogs } from '../../testing/logger.ts';
import exit1AfterACrash from '../update-0-8-680/exit-1-after-a-crash.ts';
import {
  answeringRouteImport,
  answeringRouteStep,
} from './move-backends-to-hono-5.ts';
import moveBackendsToZukhrufEvlog from './move-backends-to-zukhruf-evlog.ts';
import {
  appTsBefore,
  envTsBefore,
  loggingTsBefore,
  serverTsBefore,
  uiRouteTsBefore,
} from './written-before-evlog.ts';

const name = 'move-backends-to-zukhruf-evlog';
const sources = [
  'apps/backend/src/logging.ts',
  'apps/backend/src/app.ts',
  'apps/backend/src/env.ts',
  'apps/backend/src/server.ts',
];
const uiRoutePath = 'apps/backend/src/routes/ui.route.ts';

interface Manifest {
  dependencies?: Record<string, string>;
}

/** The other generators of a workspace, which add lines to the backend's files. */
type Stack = (tree: Tree) => Promise<void>;

const backendAlone: Stack = async () => {};

const fullStack: Stack = async (tree) => {
  await reactAppGenerator(tree, { directory: 'apps/web' });
  await pairGenerator(tree, { api: 'apps/backend', web: 'apps/web' });
  await prismaGenerator(tree, {
    directory: 'packages/db',
    backend: 'apps/backend',
  });
  await authGenerator(tree, {
    backend: 'apps/backend',
    db: 'packages/db',
    web: 'apps/web',
  });
};

/** A workspace as today's generators write it. */
async function today(stack: Stack): Promise<Tree> {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  await stack(tree);
  return tree;
}

/**
 * A workspace as the generators wrote it before #6701: node-app's files,
 * manifest and env files of then, and the other generators run over them.
 */
async function beforeEvlog(stack: Stack): Promise<Tree> {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  tree.write('apps/backend/src/app.ts', appTsBefore);
  tree.write('apps/backend/src/env.ts', envTsBefore(3000));
  tree.write('apps/backend/src/logging.ts', loggingTsBefore('backend'));
  tree.write('apps/backend/src/server.ts', serverTsBefore);
  updateJson(tree, 'apps/backend/package.json', (manifest: Manifest) => {
    delete manifest.dependencies?.['@zukhruf/evlog'];
    return manifest;
  });
  for (const path of ['apps/backend/.env.example', 'apps/backend/.env']) {
    const content = tree.read(path, 'utf-8') ?? '';
    assert.ok(content.endsWith(deploymentEnvironmentEntry), path);
    tree.write(path, content.slice(0, -deploymentEnvironmentEntry.length));
  }
  await stack(tree);
  if (tree.exists(uiRoutePath)) tree.write(uiRoutePath, uiRouteTsBefore);
  return tree;
}

function read(tree: Tree, path: string): string | null {
  return tree.read(path, 'utf-8');
}

test('a backend that node-app wrote before @zukhruf/evlog gets the files, the dependency and the env entry that node-app writes now', async () => {
  const expected = await today(backendAlone);
  const tree = await beforeEvlog(backendAlone);

  const logs = await captureLogs(() => moveBackendsToZukhrufEvlog(tree));
  // The migration of 0.8.680 then brings the crash record of server.ts.
  await captureLogs(() => exit1AfterACrash(tree));

  for (const path of [
    ...sources,
    'apps/backend/.env.example',
    'apps/backend/.env',
  ]) {
    assert.equal(read(tree, path), read(expected, path), path);
  }
  assert.deepEqual(
    readJson(tree, 'apps/backend/package.json'),
    readJson(expected, 'apps/backend/package.json'),
  );
  assert.deepEqual(
    logs.info.map(([message]) => message),
    [`${name}: apps/backend imports @zukhruf/evlog`],
  );
});

test('the lines that pair, prisma and auth added stay, and the ui route of pair moves too', async () => {
  const expected = await today(fullStack);
  const tree = await beforeEvlog(fullStack);

  await captureLogs(() => moveBackendsToZukhrufEvlog(tree));
  // The migration of 0.8.680 then brings the crash record of server.ts.
  await captureLogs(() => exit1AfterACrash(tree));

  for (const path of [...sources, uiRoutePath]) {
    assert.equal(read(tree, path), read(expected, path), path);
  }
  assert.equal(
    readJson<Manifest>(tree, 'apps/backend/package.json').dependencies?.[
      '@zukhruf/evlog'
    ],
    readJson<Manifest>(expected, 'apps/backend/package.json').dependencies?.[
      '@zukhruf/evlog'
    ],
  );
  assert.match(
    read(tree, 'apps/backend/.env.example') ?? '',
    /^DEPLOYMENT_ENVIRONMENT=local$/m,
  );
});

test('a logging.ts that node-app wrote for Hono 4 moves too, whichever migration of 0.8.639 runs first', async () => {
  const expected = await today(backendAlone);
  const tree = await beforeEvlog(backendAlone);
  tree.write(
    'apps/backend/src/logging.ts',
    loggingTsBefore('backend')
      .replace(answeringRouteImport, "import { routePath } from 'hono/route';")
      .replace(
        answeringRouteStep,
        `    // routePath() with the default index reads the handler that answered; an
    // explicit -1 would pick the last *matched* route (a catch-all).
    const matchedPath = routePath(context);
    if (matchedPath) {
      requestLogger?.set({ route: matchedPath });
    }
`,
      ),
  );

  await captureLogs(() => moveBackendsToZukhrufEvlog(tree));

  assert.equal(
    read(tree, 'apps/backend/src/logging.ts'),
    read(expected, 'apps/backend/src/logging.ts'),
  );
});

test('an app.ts that lost the lines node-app wrote leaves the whole backend as it is, and is logged', async () => {
  const tree = await beforeEvlog(backendAlone);
  tree.write(
    'apps/backend/src/app.ts',
    appTsBefore.replace(
      '  evlog(evlogMiddlewareOptions),\n',
      "  evlog({ ...evlogMiddlewareOptions, exclude: ['/api/metrics'] }),\n",
    ),
  );
  const before = changes(tree);

  const logs = await captureLogs(() => moveBackendsToZukhrufEvlog(tree));

  assert.deepEqual(changes(tree), before);
  assert.deepEqual(
    logs.info.map(([message]) => message),
    [
      `${name}: apps/backend/src/app.ts lost the lines node-app wrote`,
      `${name}: apps/backend stays on its own evlog setup; move it to @zukhruf/evlog by hand, as node-app writes it now`,
    ],
  );
});

test('a module that imports logError from logging.ts leaves the whole backend as it is, and is logged with its line', async () => {
  const tree = await beforeEvlog(fullStack);
  const edited = uiRouteTsBefore.replace(
    '    process.exit(1);\n  }\n}\n',
    '    process.exit(2);\n  }\n}\n',
  );
  tree.write(uiRoutePath, edited);
  const line =
    edited.split('\n').findIndex((text) => text.includes('logError }')) + 1;
  const before = changes(tree);

  const logs = await captureLogs(() => moveBackendsToZukhrufEvlog(tree));

  assert.deepEqual(changes(tree), before);
  assert.deepEqual(
    logs.info.map(([message]) => message),
    [
      `${name}: ${uiRoutePath}:${line} imports an export that logging.ts of @zukhruf/evlog has not`,
      `${name}: apps/backend stays on its own evlog setup; move it to @zukhruf/evlog by hand, as node-app writes it now`,
    ],
  );
});

test('a backend that node-app wrote on @zukhruf/evlog stays, with nothing logged', async () => {
  const tree = await today(fullStack);
  const before = changes(tree);

  const logs = await captureLogs(() => moveBackendsToZukhrufEvlog(tree));

  assert.deepEqual(changes(tree), before);
  assert.deepEqual(logs.info, []);
});
