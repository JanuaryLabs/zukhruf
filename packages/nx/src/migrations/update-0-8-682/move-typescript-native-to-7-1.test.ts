import assert from 'node:assert/strict';

import {
  type Tree,
  addProjectConfiguration,
  readJson,
  updateJson,
  writeJson,
} from '@nx/devkit';

import { test } from '@zukhruf/parameterized-test';

import { initializedTree } from '../../testing/generator-tree.ts';
import moveTypescriptNativeTo71 from './move-typescript-native-to-7-1.ts';

interface Manifest {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

const installStep =
  'move-typescript-native-to-7-1: run npm install, then fix what TypeScript 7.1 reports (its release notes: https://devblogs.microsoft.com/typescript/announcing-typescript-7-1/); an exported destructuring, such as export const { format: count } = …, is a binding pattern in the .d.ts since 7.1 and API Extractor fails on it';

function pinRoot(tree: Tree, version: string): void {
  updateJson(tree, 'package.json', (manifest: Manifest) => ({
    ...manifest,
    devDependencies: {
      ...manifest.devDependencies,
      '@typescript/native': version,
    },
  }));
}

function project(tree: Tree, root: string, manifest: Manifest): void {
  addProjectConfiguration(tree, root.replace('/', '-'), { root });
  writeJson(tree, `${root}/package.json`, { name: root, ...manifest });
}

void test.each(
  [
    { declared: 'npm:typescript@7.0.2', moves: true },
    { declared: 'npm:typescript@7.1.1-rc', moves: true },
    { declared: 'npm:typescript@7.1.2-rc', moves: true },
    { declared: 'npm:typescript@~7.1.2', moves: false },
    { declared: 'npm:typescript@7.2.0-dev.20261217.1', moves: false },
  ],
  ({ declared, moves }) =>
    test(`a root that declares @typescript/native ${declared} ${moves ? 'moves to npm:typescript@7.1.2' : 'stays'}, and the typescript alias stays`, async () => {
      const tree = await initializedTree();
      pinRoot(tree, declared);

      const { nextSteps } = await moveTypescriptNativeTo71(tree);

      const { devDependencies } = readJson<Manifest>(tree, 'package.json');
      assert.equal(
        devDependencies?.['@typescript/native'],
        moves ? 'npm:typescript@7.1.2' : declared,
      );
      assert.equal(
        devDependencies?.['typescript'],
        'npm:@typescript/typescript6@6.0.2',
      );
      assert.deepEqual(
        nextSteps,
        moves
          ? [
              `move-typescript-native-to-7-1: package.json @typescript/native ${declared} -> npm:typescript@7.1.2`,
              installStep,
            ]
          : [],
      );
    }),
);

test('a project that declares @typescript/native below 7.1.2 moves in its own section, and a project that does not declare it is not given it', async () => {
  const tree = await initializedTree();
  project(tree, 'libs/pinned', {
    dependencies: { '@typescript/native': 'npm:typescript@7.0.2' },
  });
  project(tree, 'libs/plain', { dependencies: { zod: '4.6.7' } });

  const { nextSteps } = await moveTypescriptNativeTo71(tree);

  assert.deepEqual(readJson<Manifest>(tree, 'libs/pinned/package.json'), {
    name: 'libs/pinned',
    dependencies: { '@typescript/native': 'npm:typescript@7.1.2' },
  });
  assert.deepEqual(readJson<Manifest>(tree, 'libs/plain/package.json'), {
    name: 'libs/plain',
    dependencies: { zod: '4.6.7' },
  });
  assert.deepEqual(nextSteps, [
    'move-typescript-native-to-7-1: libs/pinned/package.json @typescript/native npm:typescript@7.0.2 -> npm:typescript@7.1.2',
    installStep,
  ]);
});

test('a root that does not declare @typescript/native is not given it, and there is no next step', async () => {
  const tree = await initializedTree();
  updateJson(tree, 'package.json', (manifest: Manifest) => {
    delete manifest.devDependencies?.['@typescript/native'];
    return manifest;
  });

  const { nextSteps } = await moveTypescriptNativeTo71(tree);

  assert.equal(
    readJson<Manifest>(tree, 'package.json').devDependencies?.[
      '@typescript/native'
    ],
    undefined,
  );
  assert.deepEqual(nextSteps, []);
});
