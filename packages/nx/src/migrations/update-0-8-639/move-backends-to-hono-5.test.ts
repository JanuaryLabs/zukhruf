import assert from 'node:assert/strict';
import { test } from 'node:test';

import { type Tree, readJson, updateJson } from '@nx/devkit';

import nodeAppGenerator from '../../generators/node-app/generator.ts';
import { changes, generatorTree } from '../../testing/generator-tree.ts';
import { captureLogs } from '../../testing/logger.ts';
import moveBackendsToHono5, {
  answeringRouteImport,
  answeringRouteStep,
} from './move-backends-to-hono-5.ts';
import { loggingTsBefore } from './written-before-evlog.ts';

const manifestPath = 'apps/backend/package.json';
const loggingPath = 'apps/backend/src/logging.ts';

interface Manifest {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

/** The pins of apps/backend/package.json as node-app 0.8.633 wrote them. */
const hono4Pins = {
  '@hono/node-server': '2.1.9',
  '@sdk-it/hono': '0.53.10',
  evlog: '2.35.1',
  hono: '4.13.20',
};

/** The route step of logging.ts as node-app wrote it before Hono 5 (fe2f0467). */
const hono4Import = "import { routePath } from 'hono/route';";
const hono4Step = `    await next();

    // routePath() with the default index reads the handler that answered; an
    // explicit -1 would pick the last *matched* route (a catch-all).
    const matchedPath = routePath(context);
    if (matchedPath) {
      requestLogger?.set({ route: matchedPath });
    }
  };`;

/** The logging.ts that node-app wrote for Hono 5, before @zukhruf/evlog (#6701). */
const hono5Logging = loggingTsBefore('backend');

/** A backend as node-app 0.8.633 wrote it: hono 4 pins and the routePath() step. */
async function hono4Backend(): Promise<Tree> {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  updateJson(tree, manifestPath, (manifest: Manifest) => ({
    ...manifest,
    dependencies: { ...manifest.dependencies, ...hono4Pins },
  }));
  const hono5Step = `    await next();\n\n${answeringRouteStep}  };`;
  assert.ok(hono5Logging.includes(hono5Step), 'logging.ts has no route step');
  tree.write(
    loggingPath,
    hono5Logging
      .replace(answeringRouteImport, hono4Import)
      .replace(hono5Step, hono4Step),
  );
  return tree;
}

test('a backend that node-app wrote for hono 4 gets the pins and the route step that node-app writes now', async () => {
  const today = generatorTree();
  await nodeAppGenerator(today, { directory: 'apps/backend' });
  const tree = await hono4Backend();

  const logs = await captureLogs(() => moveBackendsToHono5(tree));

  assert.deepEqual(
    readJson<Manifest>(tree, manifestPath),
    readJson<Manifest>(today, manifestPath),
  );
  assert.equal(tree.read(loggingPath, 'utf-8'), hono5Logging);
  assert.deepEqual(
    logs.info.map(([message]) => message),
    [
      `move-backends-to-hono-5: ${manifestPath} hono 4.13.20 -> 5.0.3`,
      `move-backends-to-hono-5: ${manifestPath} evlog 2.35.1 -> 2.40.1`,
      `move-backends-to-hono-5: ${manifestPath} @sdk-it/hono 0.53.10 -> 0.53.17`,
      `move-backends-to-hono-5: ${manifestPath} @hono/node-server 2.1.9 -> 2.1.13`,
      `move-backends-to-hono-5: ${loggingPath} stamps the route that answered, not its own, on Hono 5`,
    ],
  );
});

test('a pin above node-app’s stays, a range below it moves, and a hono package the backend does not declare is not added', async () => {
  const tree = await hono4Backend();
  updateJson(tree, manifestPath, (manifest: Manifest) => {
    delete manifest.dependencies?.['@hono/node-server'];
    delete manifest.dependencies?.['hono'];
    return {
      ...manifest,
      dependencies: { ...manifest.dependencies, evlog: '2.99.0' },
      devDependencies: { hono: '^4.13.20' },
    };
  });

  await captureLogs(() => moveBackendsToHono5(tree));

  const { dependencies, devDependencies } = readJson<Manifest>(
    tree,
    manifestPath,
  );
  assert.equal(dependencies?.['evlog'], '2.99.0');
  assert.equal(dependencies?.['@hono/node-server'], undefined);
  assert.equal(dependencies?.['hono'], undefined);
  assert.deepEqual(devDependencies, { hono: '5.0.3' });
});

test('a logging.ts that calls routePath() in another form stays, and each call is logged with its line', async () => {
  const tree = await hono4Backend();
  const edited = (tree.read(loggingPath, 'utf-8') ?? '').replace(
    'const matchedPath = routePath(context);',
    'const matchedPath = routePath(context) || routePath(context, -1);',
  );
  tree.write(loggingPath, edited);
  const line =
    edited.split('\n').findIndex((text) => text.includes('= routePath(')) + 1;

  const logs = await captureLogs(() => moveBackendsToHono5(tree));

  assert.equal(tree.read(loggingPath, 'utf-8'), edited);
  assert.ok(
    logs.info.some(
      ([message]) =>
        message ===
        `move-backends-to-hono-5: ${loggingPath}:${line} calls routePath(); after await next(), Hono 5 gives it the route of the middleware that calls it`,
    ),
    JSON.stringify(logs.info),
  );
});

test('a backend that node-app wrote for Hono 5 stays, with nothing logged', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  const before = changes(tree);

  const logs = await captureLogs(() => moveBackendsToHono5(tree));

  assert.deepEqual(changes(tree), before);
  assert.deepEqual(logs.info, []);
});
