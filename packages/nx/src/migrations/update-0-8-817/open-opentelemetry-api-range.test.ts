import assert from 'node:assert/strict';

import { type Tree, readJson, writeJson } from '@nx/devkit';

import { test } from '@zukhruf/parameterized-test';

import { changes, generatorTree } from '../../testing/generator-tree.ts';
import openOpentelemetryApiRange from './open-opentelemetry-api-range.ts';

const name = 'open-opentelemetry-api-range';
const api = '@opentelemetry/api';

/** A workspace with the root manifest and the one of a package that is no backend of node-app. */
function workspaceOf(root: object, project: object): Tree {
  const tree = generatorTree();
  writeJson(tree, 'package.json', {
    name: '@acme/source',
    workspaces: ['packages/*'],
    ...root,
  });
  writeJson(tree, 'packages/spans/package.json', {
    name: '@acme/spans',
    ...project,
  });
  return tree;
}

test('an exact pin becomes the caret range of its version in each package.json, the root override goes, and a second run changes nothing', async () => {
  const tree = workspaceOf(
    {
      devDependencies: { [api]: '1.9.0' },
      overrides: { [api]: '1.9.1', hono: '$hono' },
    },
    { dependencies: { [api]: '1.9.1', zod: '4.6.7' } },
  );

  const { nextSteps } = await openOpentelemetryApiRange(tree);

  assert.deepEqual(readJson(tree, 'package.json'), {
    name: '@acme/source',
    workspaces: ['packages/*'],
    devDependencies: { [api]: '^1.9.0' },
    overrides: { hono: '$hono' },
  });
  assert.deepEqual(readJson(tree, 'packages/spans/package.json'), {
    name: '@acme/spans',
    dependencies: { [api]: '^1.9.1', zod: '4.6.7' },
  });
  assert.deepEqual(nextSteps, [
    `${name}: package.json ${api} 1.9.0 -> ^1.9.0`,
    `${name}: packages/spans/package.json ${api} 1.9.1 -> ^1.9.1`,
    `${name}: package.json overrides ${api} 1.9.1 -> removed`,
  ]);
  const migrated = changes(tree);
  const { nextSteps: again } = await openOpentelemetryApiRange(tree);
  assert.deepEqual(changes(tree), migrated);
  assert.deepEqual(again, []);
});

test('overrides that held only the API go as a whole', async () => {
  const tree = workspaceOf({ overrides: { [api]: '1.9.1' } }, {});

  await openOpentelemetryApiRange(tree);

  assert.deepEqual(readJson(tree, 'package.json'), {
    name: '@acme/source',
    workspaces: ['packages/*'],
  });
});

void test.each(
  ['^1.9.1', '~1.9.0', '>=1.3.0 <1.10.0', 'workspace:*'],
  (range) =>
    test(`the range ${range} stays`, async () => {
      const tree = workspaceOf({}, { dependencies: { [api]: range } });
      const before = changes(tree);

      const { nextSteps } = await openOpentelemetryApiRange(tree);

      assert.deepEqual(changes(tree), before);
      assert.deepEqual(nextSteps, []);
    }),
);

test('an override inside another package, one with an object and one that names a root dependency stay, all in one next step', async () => {
  const tree = workspaceOf(
    {
      overrides: {
        '@ai-sdk/otel': { [api]: '1.9.1' },
        [`${api}@1.8.0`]: { '.': '1.9.1' },
        [api]: `$${api}`,
      },
    },
    {},
  );
  const before = changes(tree);

  const { nextSteps } = await openOpentelemetryApiRange(tree);

  assert.deepEqual(changes(tree), before);
  assert.deepEqual(nextSteps, [
    `${name}: package.json still overrides ${api} in overrides["@ai-sdk/otel"]["${api}"] and overrides["${api}@1.8.0"] and overrides["${api}"]. Remove it by hand when npm install passes without it`,
  ]);
});
