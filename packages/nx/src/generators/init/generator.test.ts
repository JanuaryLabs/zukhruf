import assert from 'node:assert/strict';
import { matchesGlob } from 'node:path';
import { test } from 'node:test';

import { type Tree, writeJson } from '@nx/devkit';
import { createTreeWithEmptyWorkspace } from '@nx/devkit/testing';
import { format } from 'prettier';

import {
  readKeys,
  readManifest,
  readNxJson,
} from '../../testing/generated-json.ts';
import { changes } from '../../testing/generator-tree.ts';
import { nxVersion } from '../versions.ts';
import initGenerator from './generator.ts';

/** A workspace with the root package name `name`, and no formatter config. */
function workspace(name = '@acme/source'): Tree {
  const tree = createTreeWithEmptyWorkspace({ formatter: 'none' });
  tree.delete('tsconfig.base.json');
  writeJson(tree, 'package.json', {
    name,
    dependencies: {},
    devDependencies: {},
  });
  return tree;
}

test('a root package name with no scope stops the generator', async () => {
  const tree = workspace('acme');

  await assert.rejects(initGenerator(tree), /"acme" has no scope/);
});

test('each hook that the generator creates is executable', async () => {
  const tree = workspace();

  await initGenerator(tree);

  const modes = tree
    .listChanges()
    .filter((change) => matchesGlob(change.path, '.husky/*.ts'))
    .map((change) => [change.path, change.options?.mode] as const);
  assert.deepEqual(
    new Map(modes),
    new Map([
      ['.husky/commit-msg.ts', '755'],
      ['.husky/pre-commit.ts', '755'],
      ['.husky/pre-push.ts', '755'],
    ]),
  );
});

test('the Nx family gets one exact version, also over a newer one', async () => {
  const tree = workspace();
  writeJson(tree, 'package.json', {
    name: '@acme/source',
    dependencies: { '@nx/node': '24.9.0' },
    devDependencies: { nx: '24.9.0', '@nx/js': '^24.0.0' },
  });

  await initGenerator(tree);

  const { dependencies, devDependencies } = readManifest(tree, 'package.json');
  assert.equal(dependencies['@nx/node'], nxVersion);
  assert.partialDeepStrictEqual(devDependencies, {
    nx: nxVersion,
    '@nx/devkit': nxVersion,
    '@nx/eslint': nxVersion,
    '@nx/eslint-plugin': nxVersion,
    '@nx/js': nxVersion,
  });
});

test('a root tool that is there keeps its version', async () => {
  const tree = workspace();
  writeJson(tree, 'package.json', {
    name: '@acme/source',
    devDependencies: {
      eslint: '10.1.0',
      '@zukhruf/nx': 'file:../zukhruf-nx.tgz',
    },
    allowScripts: { nx: true },
  });

  await initGenerator(tree);

  const { devDependencies, allowScripts } = readManifest(tree, 'package.json');
  assert.equal(devDependencies['eslint'], '10.1.0');
  assert.equal(devDependencies['@zukhruf/nx'], 'file:../zukhruf-nx.tgz');
  assert.deepEqual(allowScripts, { nx: true, 'unrs-resolver': false });
});

test('a second run changes nothing', async () => {
  const tree = workspace();
  await initGenerator(tree);
  const firstRun = changes(tree);

  await initGenerator(tree);

  assert.deepEqual(changes(tree), firstRun);
});

test('the target defaults and lines that are there stay', async () => {
  const tree = workspace();
  writeJson(tree, 'nx.json', {
    plugins: ['@nx/vite/plugin', '@nx/eslint/plugin'],
    namedInputs: { production: ['default', '!{projectRoot}/sdk-it.config.ts'] },
    targetDefaults: {
      build: { dependsOn: ['^build', '^sdk'] },
      typecheck: { dependsOn: ['^typecheck', 'lint', 'format:check', '^sdk'] },
      serve: { continuous: true, cache: false },
    },
  });
  tree.write('.gitignore', '/.scratch/\nnode_modules/');

  await initGenerator(tree);

  const nxJson = readNxJson(tree);
  assert.deepEqual(nxJson.targetDefaults.build, {
    dependsOn: ['^build', '^sdk', 'generate', '...'],
    inputs: ['...', { dependentTasksOutputFiles: '**/*.ts' }],
  });
  assert.deepEqual(nxJson.targetDefaults.typecheck.dependsOn, [
    '^typecheck',
    'lint',
    'format:check',
    '^sdk',
    '...',
    'generate',
  ]);
  assert.deepEqual(nxJson.targetDefaults.serve, {
    continuous: false,
    cache: false,
    options: { env: { NODE_ENV: 'production' } },
  });
  assert.deepEqual(nxJson.namedInputs.production.slice(0, 2), [
    'default',
    '!{projectRoot}/sdk-it.config.ts',
  ]);
  assert.deepEqual(
    nxJson.plugins.map((entry: string | { plugin: string }) =>
      typeof entry === 'string' ? entry : entry.plugin,
    ),
    [
      '@nx/js/typescript',
      '@nx/vite/plugin',
      '@nx/eslint/plugin',
      '@zukhruf/nx/lint',
      '@zukhruf/nx/format',
      '@zukhruf/nx/test',
      '@zukhruf/nx/api-report',
      '@zukhruf/nx/dataset',
    ],
  );
  const gitignore = tree.read('.gitignore', 'utf-8') ?? '';
  assert.ok(
    gitignore.startsWith('/.scratch/\nnode_modules/\n.nx/\n'),
    gitignore,
  );
  assert.equal(
    gitignore.split('\n').filter((line) => line === 'node_modules/').length,
    1,
  );
});

test('the prettier config keeps a side-effect import where it is', async () => {
  const tree = workspace();
  await initGenerator(tree);
  const source = [
    "import './instrument.ts';",
    "import { readFile } from 'node:fs/promises';",
    '',
    'await readFile(import.meta.filename);',
    '',
  ].join('\n');

  const formatted = await format(source, {
    ...readKeys(tree, '.prettierrc'),
    filepath: 'src/main.ts',
  });

  // Not ./startup: importOrder puts it first with or without the option.
  assert.equal(
    formatted,
    [
      "import './instrument.ts';",
      '',
      "import { readFile } from 'node:fs/promises';",
      '',
      'await readFile(import.meta.filename);',
      '',
    ].join('\n'),
  );
});

test('a prettier config that is there stays', async () => {
  const tree = workspace();
  writeJson(tree, '.prettierrc', { singleQuote: false });

  await initGenerator(tree);

  assert.deepEqual(readKeys(tree, '.prettierrc'), { singleQuote: false });
});

test('a cache cap that is there stays', async () => {
  const tree = workspace();
  writeJson(tree, 'nx.json', { maxCacheSize: '5GB' });

  await initGenerator(tree);

  assert.equal(readNxJson(tree).maxCacheSize, '5GB');
});

test('the test and serve target defaults run under production, and a NODE_ENV that is there stays', async () => {
  const tree = workspace();
  writeJson(tree, 'nx.json', {
    targetDefaults: {
      serve: { options: { env: { NODE_ENV: 'staging', PORT: '1' } } },
    },
  });

  await initGenerator(tree);

  const { targetDefaults } = readNxJson(tree);
  assert.deepEqual(targetDefaults.test.options, {
    env: { NODE_ENV: 'production' },
  });
  assert.deepEqual(targetDefaults.serve.options.env, {
    NODE_ENV: 'staging',
    PORT: '1',
  });
  assert.equal(targetDefaults.build.options, undefined);
});
