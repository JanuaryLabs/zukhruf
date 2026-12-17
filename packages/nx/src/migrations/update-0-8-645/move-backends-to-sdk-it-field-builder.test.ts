import assert from 'node:assert/strict';
import { test } from 'node:test';

import { readJson, updateJson } from '@nx/devkit';

import nodeAppGenerator from '../../generators/node-app/generator.ts';
import { changes, generatorTree } from '../../testing/generator-tree.ts';
import { captureLogs } from '../../testing/logger.ts';
import moveBackendsToSdkItFieldBuilder from './move-backends-to-sdk-it-field-builder.ts';

const manifestPath = 'apps/backend/package.json';

interface Manifest {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

const fieldBuilderStep = `move-backends-to-sdk-it-field-builder: apps/backend rewrite each { select: payload.<source>.<name>, against: schema } field of validate() in its routes as payload.<source>('<name>', schema), and { select: payload.body, against: schema } as payload.body(schema): sdk-it's analysis fails on the old form since @sdk-it/hono 0.53.15 (its README, "Migrating to the field builder")`;

test('a backend that node-app wrote with @sdk-it/hono 0.53.14 gets the manifest node-app writes now, and the log names the move and the rewrite its routes need', async () => {
  const today = generatorTree();
  await nodeAppGenerator(today, { directory: 'apps/backend' });
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  updateJson(tree, manifestPath, (manifest: Manifest) => ({
    ...manifest,
    dependencies: { ...manifest.dependencies, '@sdk-it/hono': '0.53.14' },
  }));

  const logs = await captureLogs(() => moveBackendsToSdkItFieldBuilder(tree));

  assert.deepEqual(
    readJson<Manifest>(tree, manifestPath),
    readJson<Manifest>(today, manifestPath),
  );
  assert.deepEqual(
    logs.info.map(([message]) => message),
    [
      `move-backends-to-sdk-it-field-builder: ${manifestPath} @sdk-it/hono 0.53.14 -> 0.53.17`,
      fieldBuilderStep,
    ],
  );
});

test('a pin above node-app’s and one that is not semver stay, a range below it moves in its section, and a backend that does not declare @sdk-it/hono is not given it', async () => {
  const tree = generatorTree();
  for (const directory of [
    'apps/above',
    'apps/workspace',
    'apps/range',
    'apps/without',
  ])
    await nodeAppGenerator(tree, { directory });
  const pin = (directory: string, manifest: Manifest) =>
    updateJson(tree, `${directory}/package.json`, (written: Manifest) => {
      delete written.dependencies?.['@sdk-it/hono'];
      return {
        ...written,
        dependencies: { ...written.dependencies, ...manifest.dependencies },
        devDependencies: {
          ...written.devDependencies,
          ...manifest.devDependencies,
        },
      };
    });
  pin('apps/above', { dependencies: { '@sdk-it/hono': '0.54.0' } });
  pin('apps/workspace', { dependencies: { '@sdk-it/hono': 'workspace:*' } });
  pin('apps/range', { devDependencies: { '@sdk-it/hono': '^0.53.10' } });
  pin('apps/without', {});

  await captureLogs(() => moveBackendsToSdkItFieldBuilder(tree));

  const sdkItHono = (directory: string) => {
    const { dependencies, devDependencies } = readJson<Manifest>(
      tree,
      `${directory}/package.json`,
    );
    return {
      dependencies: dependencies?.['@sdk-it/hono'],
      devDependencies: devDependencies?.['@sdk-it/hono'],
    };
  };
  assert.deepEqual(sdkItHono('apps/above'), {
    dependencies: '0.54.0',
    devDependencies: undefined,
  });
  assert.deepEqual(sdkItHono('apps/workspace'), {
    dependencies: 'workspace:*',
    devDependencies: undefined,
  });
  assert.deepEqual(sdkItHono('apps/range'), {
    dependencies: undefined,
    devDependencies: '0.53.17',
  });
  assert.deepEqual(sdkItHono('apps/without'), {
    dependencies: undefined,
    devDependencies: undefined,
  });
});

test('a backend that node-app wrote with @sdk-it/hono 0.53.17 stays, with nothing logged', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  const before = changes(tree);

  const logs = await captureLogs(() => moveBackendsToSdkItFieldBuilder(tree));

  assert.deepEqual(changes(tree), before);
  assert.deepEqual(logs.info, []);
});
