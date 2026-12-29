import assert from 'node:assert/strict';
import { test } from 'node:test';

import { type Tree, writeJson } from '@nx/devkit';

import { readManifest } from '../../testing/generated-json.ts';
import { changes, generatorTree } from '../../testing/generator-tree.ts';
import dropEslintPluginPins from './drop-eslint-plugin-pins.ts';

type Pins = Record<string, string>;

interface Locked {
  link?: boolean;
  resolved?: string;
  dependencies?: Pins;
  devDependencies?: Pins;
  peerDependencies?: Pins;
  peerDependenciesMeta?: Record<string, { optional: boolean }>;
}

/** What npm installs for @zukhruf/eslint of this release, in the parts that the cases need. */
const broughtByEslint: Record<string, Locked> = {
  'node_modules/@zukhruf/eslint': {
    dependencies: {
      'eslint-plugin-package-json': '^1.15.0',
      'eslint-plugin-regexp': '^3.3.3',
      'jsonc-eslint-parser': '^3.3.2',
    },
  },
  'node_modules/eslint-plugin-package-json': {
    dependencies: { 'eslint-json-compat-utils': '^0.2.3' },
  },
  'node_modules/eslint-json-compat-utils': {
    peerDependencies: { 'jsonc-eslint-parser': '^2.4.0 || ^3.0.0' },
  },
  'node_modules/eslint-plugin-regexp': {},
  'node_modules/jsonc-eslint-parser': {},
};

/** A repo whose root declares @zukhruf/eslint and `pins`, with the lockfile that npm writes for them and `locked`. */
function host(pins: Pins, locked: Record<string, Locked> = {}): Tree {
  const tree = generatorTree();
  const devDependencies = { '@zukhruf/eslint': '0.8.780', ...pins };
  writeJson(tree, 'package.json', { name: '@acme/source', devDependencies });
  writeJson(tree, 'package-lock.json', {
    name: '@acme/source',
    lockfileVersion: 3,
    packages: { '': { devDependencies }, ...broughtByEslint, ...locked },
  });
  return tree;
}

const rootPins = (tree: Tree) =>
  readManifest(tree, 'package.json').devDependencies;

test('a package that the repo names in an import stays, and the next step names the line', async () => {
  const path = 'eslint.config.mjs';
  const line = 2;
  const tree = host({ 'jsonc-eslint-parser': '3.3.2' });
  tree.write(
    path,
    `import nx from '@nx/eslint-plugin';\nimport * as jsonc from 'jsonc-eslint-parser';\n`,
  );

  const { nextSteps } = await dropEslintPluginPins(tree);

  assert.equal(rootPins(tree)['jsonc-eslint-parser'], '3.3.2');
  assert.deepEqual(nextSteps, [
    `drop-eslint-plugin-pins: jsonc-eslint-parser stays, because ${path}:${line} names it.`,
  ]);
});

test('a package that npm overrides reads as $name stays, because npm takes that version from the root', async () => {
  const tree = host({ 'jsonc-eslint-parser': '3.3.2' });
  writeJson(tree, 'package.json', {
    name: '@acme/source',
    devDependencies: {
      '@zukhruf/eslint': '0.8.780',
      'jsonc-eslint-parser': '3.3.2',
    },
    overrides: {
      'other-plugin': { 'jsonc-eslint-parser': '$jsonc-eslint-parser' },
    },
  });

  await dropEslintPluginPins(tree);

  assert.equal(rootPins(tree)['jsonc-eslint-parser'], '3.3.2');
});

test('a package that another package of the repo requires as a peer stays, also when that package is not a direct dependency', async () => {
  const tree = host(
    { 'eslint-config-acme': '1.0.0', 'jsonc-eslint-parser': '3.3.2' },
    {
      'node_modules/eslint-config-acme': {
        dependencies: { 'eslint-plugin-acme': '^1.0.0' },
      },
      'node_modules/eslint-config-acme/node_modules/eslint-plugin-acme': {
        peerDependencies: { 'jsonc-eslint-parser': '^3.0.0' },
      },
    },
  );

  const { nextSteps } = await dropEslintPluginPins(tree);

  assert.equal(rootPins(tree)['jsonc-eslint-parser'], '3.3.2');
  assert.deepEqual(nextSteps, [
    'drop-eslint-plugin-pins: jsonc-eslint-parser stays, because eslint-plugin-acme requires it as a peer.',
  ]);
});

test('a workspace package keeps the plugin that it declares, with a next step that names it, and the root loses its own', async () => {
  const web = {
    name: '@acme/web',
    dependencies: { 'yaml-eslint-parser': '2.1.0' },
    devDependencies: { 'eslint-plugin-regexp': '3.3.3' },
  };
  const tree = host(
    { 'eslint-plugin-regexp': '3.3.3' },
    {
      'apps/web': web,
      'node_modules/@acme/web': { resolved: 'apps/web', link: true },
    },
  );
  writeJson(tree, 'apps/web/package.json', web);
  writeJson(tree, 'apps/web/project.json', { name: 'web' });
  writeJson(tree, 'apps/api/package.json', { name: '@acme/api' });
  writeJson(tree, 'apps/api/project.json', { name: 'api' });
  writeJson(tree, 'infra/project.json', { name: 'infra' });
  writeJson(tree, 'project.json', { name: 'root' });

  const { nextSteps } = await dropEslintPluginPins(tree);

  assert.deepEqual(rootPins(tree), { '@zukhruf/eslint': '0.8.780' });
  assert.deepEqual(readManifest(tree, 'apps/web/package.json'), web);
  assert.deepEqual(nextSteps, [
    'drop-eslint-plugin-pins: package.json no longer declares eslint-plugin-regexp, which @zukhruf/eslint brings.',
    'drop-eslint-plugin-pins: apps/web/package.json still declares yaml-eslint-parser, eslint-plugin-regexp; delete each one that nothing in apps/web imports, because @zukhruf/eslint brings it.',
  ]);
});

test('a second run changes nothing', async () => {
  const tree = host({ 'eslint-plugin-regexp': '3.3.3' });
  await dropEslintPluginPins(tree);
  const once = changes(tree);

  const { nextSteps } = await dropEslintPluginPins(tree);

  assert.deepEqual(changes(tree), once);
  assert.deepEqual(nextSteps, []);
});
