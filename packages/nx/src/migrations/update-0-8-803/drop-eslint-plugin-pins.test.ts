import assert from 'node:assert/strict';

import { type Tree, writeJson } from '@nx/devkit';

import { test } from '@zukhruf/parameterized-test';

import { readManifest } from '../../testing/generated-json.ts';
import {
  changes,
  generatorTree,
  initializedTree,
} from '../../testing/generator-tree.ts';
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

test('a plugin that nothing else in the repo needs leaves the root package.json', async () => {
  const tree = host({ 'eslint-plugin-regexp': '3.3.3', prettier: '3.10.1' });

  const { nextSteps } = await dropEslintPluginPins(tree);

  assert.deepEqual(rootPins(tree), {
    '@zukhruf/eslint': '0.8.780',
    prettier: '3.10.1',
  });
  assert.deepEqual(nextSteps, [
    'drop-eslint-plugin-pins: package.json no longer declares eslint-plugin-regexp, which @zukhruf/eslint brings.',
  ]);
});

test('a plugin in the root dependencies leaves them too', async () => {
  const tree = host({});
  writeJson(tree, 'package.json', {
    name: '@acme/source',
    dependencies: { 'eslint-plugin-regexp': '3.3.3', zod: '4.6.7' },
    devDependencies: { '@zukhruf/eslint': '0.8.780' },
  });

  await dropEslintPluginPins(tree);

  assert.deepEqual(readManifest(tree, 'package.json').dependencies, {
    zod: '4.6.7',
  });
});

test.each(
  [
    {
      use: 'an import',
      path: 'eslint.config.mjs',
      text: `import nx from '@nx/eslint-plugin';\nimport * as jsonc from 'jsonc-eslint-parser';\n`,
      line: 2,
    },
    {
      use: 'an import of a subpath',
      path: 'tools/lint.ts',
      text: `import { parse } from 'jsonc-eslint-parser/lib';\n`,
      line: 1,
    },
    {
      use: 'a require',
      path: 'eslint.config.cjs',
      text: `const jsonc = require("jsonc-eslint-parser");\n`,
      line: 1,
    },
    {
      use: 'an import()',
      path: 'apps/web/eslint.config.js',
      text: `export default [\n  { languageOptions: { parser: await import('jsonc-eslint-parser') } },\n];\n`,
      line: 2,
    },
    {
      use: 'an externalDependencies input',
      path: 'nx.json',
      text: `{\n  "targetDefaults": {\n    "lint": {\n      "inputs": [{ "externalDependencies": ["jsonc-eslint-parser"] }]\n    }\n  }\n}\n`,
      line: 4,
    },
  ],
  ({ use, path, text, line }) =>
    test(`a package that the repo names in ${use} stays, and the next step names the line`, async () => {
      const tree = host({ 'jsonc-eslint-parser': '3.3.2' });
      tree.write(path, text);

      const { nextSteps } = await dropEslintPluginPins(tree);

      assert.equal(rootPins(tree)['jsonc-eslint-parser'], '3.3.2');
      assert.deepEqual(nextSteps, [
        `drop-eslint-plugin-pins: jsonc-eslint-parser stays, because ${path}:${line} names it.`,
      ]);
    }),
);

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

test('a package whose name only starts with the name of a plugin is no use of the plugin', async () => {
  const tree = host({ 'eslint-plugin-regexp': '3.3.3' });
  tree.write(
    'eslint.config.mjs',
    `import other from 'eslint-plugin-regexp-extra';\nexport default [other];\n`,
  );

  await dropEslintPluginPins(tree);

  assert.equal(rootPins(tree)['eslint-plugin-regexp'], undefined);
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

test('a peer of a package that only @zukhruf/eslint brings keeps nothing', async () => {
  const tree = host({
    'eslint-plugin-package-json': '1.15.0',
    'jsonc-eslint-parser': '3.3.2',
  });

  await dropEslintPluginPins(tree);

  assert.deepEqual(rootPins(tree), { '@zukhruf/eslint': '0.8.780' });
});

test('a lockfile of the release before, where the plugins are peers of @zukhruf/eslint, keeps nothing', async () => {
  const tree = host(
    { 'eslint-plugin-regexp': '3.3.3' },
    {
      'node_modules/@zukhruf/eslint': {
        peerDependencies: { 'eslint-plugin-regexp': '^3.3.3' },
      },
    },
  );

  await dropEslintPluginPins(tree);

  assert.deepEqual(rootPins(tree), { '@zukhruf/eslint': '0.8.780' });
});

test('an optional peer of another package keeps nothing', async () => {
  const tree = host(
    { '@nx/eslint-plugin': '24.2.1', 'eslint-plugin-import-x': '4.19.0' },
    {
      'node_modules/@nx/eslint-plugin': {
        peerDependencies: { 'eslint-plugin-import-x': '^4.16.2' },
        peerDependenciesMeta: { 'eslint-plugin-import-x': { optional: true } },
      },
    },
  );

  await dropEslintPluginPins(tree);

  assert.equal(rootPins(tree)['eslint-plugin-import-x'], undefined);
});

test('@eslint/js stays beside @nx/eslint-plugin, whose presets load it and whose manifest does not say so', async () => {
  const tree = host(
    { '@nx/eslint-plugin': '24.0.6', '@eslint/js': '10.0.1' },
    { 'node_modules/@nx/eslint-plugin': {} },
  );
  const before = changes(tree);

  const { nextSteps } = await dropEslintPluginPins(tree);

  assert.deepEqual(changes(tree), before);
  assert.deepEqual(nextSteps, []);
});

test('@eslint/js leaves a repo without @nx/eslint-plugin', async () => {
  const tree = host({ '@eslint/js': '10.0.1' });

  await dropEslintPluginPins(tree);

  assert.deepEqual(rootPins(tree), { '@zukhruf/eslint': '0.8.780' });
});

test('a repo with legacy-peer-deps=true loses the pins too, because npm installs dependencies in that mode', async () => {
  const tree = host({ 'eslint-plugin-regexp': '3.3.3' });
  tree.write('.npmrc', 'legacy-peer-deps=true\n');

  await dropEslintPluginPins(tree);

  assert.deepEqual(rootPins(tree), { '@zukhruf/eslint': '0.8.780' });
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

test('a repo with no package-lock.json loses the pins, and a next step says that nothing named the packages that require them', async () => {
  const tree = host({ 'eslint-plugin-regexp': '3.3.3' });
  tree.delete('package-lock.json');

  const { nextSteps } = await dropEslintPluginPins(tree);

  assert.deepEqual(rootPins(tree), { '@zukhruf/eslint': '0.8.780' });
  assert.deepEqual(nextSteps, [
    'drop-eslint-plugin-pins: no package-lock.json says which packages require eslint-plugin-regexp as a peer; if one of yours does, declare that peer again.',
    'drop-eslint-plugin-pins: package.json no longer declares eslint-plugin-regexp, which @zukhruf/eslint brings.',
  ]);
});

test('a repo that does not declare @zukhruf/eslint keeps its plugins', async () => {
  const tree = generatorTree();
  writeJson(tree, 'package.json', {
    name: '@acme/source',
    devDependencies: { 'eslint-plugin-regexp': '3.3.3' },
  });
  const before = changes(tree);

  const { nextSteps } = await dropEslintPluginPins(tree);

  assert.deepEqual(changes(tree), before);
  assert.deepEqual(nextSteps, []);
});

test('the workspace that init writes today has nothing to drop', async () => {
  const tree = await initializedTree();
  const before = changes(tree);

  const { nextSteps } = await dropEslintPluginPins(tree);

  assert.deepEqual(changes(tree), before);
  assert.deepEqual(nextSteps, []);
});

test('a second run changes nothing', async () => {
  const tree = host({ 'eslint-plugin-regexp': '3.3.3' });
  await dropEslintPluginPins(tree);
  const once = changes(tree);

  const { nextSteps } = await dropEslintPluginPins(tree);

  assert.deepEqual(changes(tree), once);
  assert.deepEqual(nextSteps, []);
});
