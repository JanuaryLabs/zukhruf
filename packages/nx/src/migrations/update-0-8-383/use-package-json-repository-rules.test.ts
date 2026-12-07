import '../../testing/temporary-workspace-root.ts';

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { logger, readJson, writeJson } from '@nx/devkit';

import { rootToolVersions } from '../../generators/versions.ts';
import { changes, generatorTree } from '../../testing/generator-tree.ts';
import usePackageJsonRepositoryRules from './use-package-json-repository-rules.ts';

const path = 'eslint.config.mjs';
const version = rootToolVersions['eslint-plugin-package-json'];
const nxConfig = `import { manifest } from '@zukhruf/eslint/nx';\nexport default [...manifest.configs.recommended];\n`;

test('the old rule key in an eslint.config becomes manifest/require-repository-directory', async (t) => {
  const info = t.mock.method(logger, 'info', () => {});
  const tree = generatorTree();
  tree.write(
    path,
    `import { manifest } from '@zukhruf/eslint/nx';\nexport default [...manifest.configs.recommended, { rules: { 'manifest/provenance-repository': 'warn', "manifest/provenance-repository-x": 'off' } }];\n`,
  );

  await usePackageJsonRepositoryRules(tree);

  assert.equal(
    tree.read(path, 'utf8'),
    `import { manifest } from '@zukhruf/eslint/nx';\nexport default [...manifest.configs.recommended, { rules: { 'manifest/require-repository-directory': 'warn', "manifest/provenance-repository-x": 'off' } }];\n`,
  );
  assert.deepEqual(
    info.mock.calls
      .map((call) => String(call.arguments[0]))
      .filter((message) => message.includes(path)),
    [
      `use-package-json-repository-rules: ${path} "manifest/provenance-repository" -> "manifest/require-repository-directory"`,
    ],
  );
});

test('each package.json that declares @zukhruf/eslint gets eslint-plugin-package-json in devDependencies, in a repo that imports @zukhruf/eslint/nx', async (t) => {
  const info = t.mock.method(logger, 'info', () => {});
  const tree = generatorTree();
  writeJson(tree, 'package.json', {
    name: 'repo',
    devDependencies: { '@zukhruf/eslint': '0.8.382' },
  });
  writeJson(tree, 'apps/web/package.json', {
    name: 'web',
    dependencies: { '@zukhruf/eslint': '0.8.382' },
  });
  writeJson(tree, 'apps/api/package.json', { name: 'api' });
  tree.write(path, nxConfig);

  await usePackageJsonRepositoryRules(tree);

  assert.deepEqual(readJson(tree, 'package.json').devDependencies, {
    '@zukhruf/eslint': '0.8.382',
    'eslint-plugin-package-json': version,
  });
  assert.deepEqual(readJson(tree, 'apps/web/package.json').devDependencies, {
    'eslint-plugin-package-json': version,
  });
  assert.deepEqual(readJson(tree, 'apps/api/package.json'), { name: 'api' });
  assert.deepEqual(
    info.mock.calls.map((call) => String(call.arguments[0])).toSorted(),
    [
      `use-package-json-repository-rules: apps/web/package.json devDependencies eslint-plugin-package-json ${version}; run npm install`,
      `use-package-json-repository-rules: package.json devDependencies eslint-plugin-package-json ${version}; run npm install`,
    ],
  );
});

test('a package.json that declares eslint-plugin-package-json keeps its version', async (t) => {
  t.mock.method(logger, 'info', () => {});
  const tree = generatorTree();
  const manifest = {
    name: 'repo',
    devDependencies: {
      '@zukhruf/eslint': '0.8.382',
      'eslint-plugin-package-json': '1.14.0',
    },
  };
  writeJson(tree, 'package.json', manifest);
  tree.write(path, nxConfig);

  await usePackageJsonRepositoryRules(tree);

  assert.deepEqual(readJson(tree, 'package.json'), manifest);
});

test('a repository that is a URL string becomes an object, with the folder as directory below the root', async (t) => {
  const info = t.mock.method(logger, 'info', () => {});
  const tree = generatorTree();
  writeJson(tree, 'package.json', {
    name: 'repo',
    repository: 'https://github.com/acme/repo',
  });
  writeJson(tree, 'libs/greet/package.json', {
    name: '@acme/greet',
    repository: 'https://github.com/acme/repo',
  });
  tree.write(path, nxConfig);

  await usePackageJsonRepositoryRules(tree);

  assert.deepEqual(readJson(tree, 'package.json').repository, {
    type: 'git',
    url: 'https://github.com/acme/repo',
  });
  assert.deepEqual(readJson(tree, 'libs/greet/package.json').repository, {
    type: 'git',
    url: 'https://github.com/acme/repo',
    directory: 'libs/greet',
  });
  assert.deepEqual(
    info.mock.calls.map((call) => String(call.arguments[0])).toSorted(),
    [
      `use-package-json-repository-rules: libs/greet/package.json repository "https://github.com/acme/repo" -> {"type":"git","url":"https://github.com/acme/repo","directory":"libs/greet"}`,
      `use-package-json-repository-rules: package.json repository "https://github.com/acme/repo" -> {"type":"git","url":"https://github.com/acme/repo"}`,
    ],
  );
});

test('a shorthand repository stays', async (t) => {
  t.mock.method(logger, 'info', () => {});
  const tree = generatorTree();
  const manifest = { name: 'repo', repository: 'github:acme/repo' };
  writeJson(tree, 'package.json', manifest);
  tree.write(path, nxConfig);

  await usePackageJsonRepositoryRules(tree);

  assert.deepEqual(readJson(tree, 'package.json'), manifest);
});

test('a repo whose eslint.config does not import @zukhruf/eslint/nx changes no package.json', async (t) => {
  t.mock.method(logger, 'info', () => {});
  const tree = generatorTree();
  writeJson(tree, 'package.json', {
    name: 'repo',
    repository: 'https://github.com/acme/repo',
    devDependencies: { '@zukhruf/eslint': '0.8.382' },
  });
  tree.write(
    path,
    `import zukhruf from '@zukhruf/eslint';\nexport default [...zukhruf.configs['base']];\n`,
  );
  const changed = changes(tree);

  await usePackageJsonRepositoryRules(tree);

  assert.deepEqual(changes(tree), changed);
});

test('a second run changes nothing', async (t) => {
  const info = t.mock.method(logger, 'info', () => {});
  const tree = generatorTree();
  writeJson(tree, 'package.json', {
    name: 'repo',
    repository: 'https://github.com/acme/repo',
    devDependencies: { '@zukhruf/eslint': '0.8.382' },
  });
  tree.write(
    path,
    `import { manifest } from '@zukhruf/eslint/nx';\nexport default [...manifest.configs.recommended, { rules: { 'manifest/provenance-repository': 'warn' } }];\n`,
  );
  await usePackageJsonRepositoryRules(tree);
  const once = changes(tree);
  const logged = info.mock.callCount();

  await usePackageJsonRepositoryRules(tree);

  assert.deepEqual(changes(tree), once);
  assert.equal(info.mock.callCount(), logged);
});

test('only files named eslint.config change', async (t) => {
  t.mock.method(logger, 'info', () => {});
  const tree = generatorTree();
  const text = `export default [{ rules: { 'manifest/provenance-repository': 'warn' } }];\n`;
  tree.write('eslint.config.ts', text);
  tree.write('apps/web/lint.mjs', text);

  await usePackageJsonRepositoryRules(tree);

  assert.equal(
    tree.read('eslint.config.ts', 'utf8'),
    `export default [{ rules: { 'manifest/require-repository-directory': 'warn' } }];\n`,
  );
  assert.equal(tree.read('apps/web/lint.mjs', 'utf8'), text);
});
