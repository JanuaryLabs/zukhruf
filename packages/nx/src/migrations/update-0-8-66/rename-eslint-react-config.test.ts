import assert from 'node:assert/strict';
import { test } from 'node:test';

import { changes, generatorTree } from '../../testing/generator-tree.ts';
import { captureLogs } from '../../testing/logger.ts';
import renameEslintReactConfig from './rename-eslint-react-config.ts';

const path = 'apps/web/eslint.config.mjs';

test('configs with the name react in single quotes becomes shadcn', async () => {
  const tree = generatorTree();
  tree.write(
    path,
    `import zukhruf from '@zukhruf/eslint';\n\nexport default [...zukhruf.configs['base'], ...zukhruf.configs['react']];\n`,
  );

  const logs = await captureLogs(() => renameEslintReactConfig(tree));

  assert.equal(
    tree.read(path, 'utf8'),
    `import zukhruf from '@zukhruf/eslint';\n\nexport default [...zukhruf.configs['base'], ...zukhruf.configs['shadcn']];\n`,
  );
  assert.deepEqual(
    logs.info.map(([message]) => message),
    [
      `rename-eslint-react-config: ${path}:3 zukhruf.configs['react'] -> zukhruf.configs['shadcn']`,
    ],
  );
});

test('configs with the name react in double quotes becomes shadcn', async () => {
  const tree = generatorTree();
  tree.write(
    path,
    `import zukhruf from '@zukhruf/eslint';\nexport default [...zukhruf.configs["react"]];\n`,
  );

  await captureLogs(() => renameEslintReactConfig(tree));

  assert.equal(
    tree.read(path, 'utf8'),
    `import zukhruf from '@zukhruf/eslint';\nexport default [...zukhruf.configs['shadcn']];\n`,
  );
});

test('configs.react becomes shadcn', async () => {
  const tree = generatorTree();
  tree.write(
    path,
    `import zukhruf from '@zukhruf/eslint';\nexport default [...zukhruf.configs.react, ...zukhruf.configs.base];\n`,
  );

  await captureLogs(() => renameEslintReactConfig(tree));

  assert.equal(
    tree.read(path, 'utf8'),
    `import zukhruf from '@zukhruf/eslint';\nexport default [...zukhruf.configs['shadcn'], ...zukhruf.configs.base];\n`,
  );
});

test('the default import of @zukhruf/eslint is found by its local name', async () => {
  const tree = generatorTree();
  tree.write(
    path,
    `import kit, { noUnassignedImport } from '@zukhruf/eslint';\nexport default [...kit.configs['react'], ...zukhruf.configs['react']];\n`,
  );

  await captureLogs(() => renameEslintReactConfig(tree));

  assert.equal(
    tree.read(path, 'utf8'),
    `import kit, { noUnassignedImport } from '@zukhruf/eslint';\nexport default [...kit.configs['shadcn'], ...zukhruf.configs['react']];\n`,
  );
});

test("'zukhruf/react' in an extends array becomes 'zukhruf/shadcn', and 'zukhruf/react-router' stays", async () => {
  const tree = generatorTree();
  tree.write(
    path,
    `import zukhruf from '@zukhruf/eslint';\nexport default [{ plugins: { zukhruf }, extends: ['zukhruf/base', "zukhruf/react", 'zukhruf/react-router'] }];\n`,
  );

  await captureLogs(() => renameEslintReactConfig(tree));

  assert.equal(
    tree.read(path, 'utf8'),
    `import zukhruf from '@zukhruf/eslint';\nexport default [{ plugins: { zukhruf }, extends: ['zukhruf/base', 'zukhruf/shadcn', 'zukhruf/react-router'] }];\n`,
  );
});

test("'zukhruf/react' outside an extends array stays", async () => {
  const tree = generatorTree();
  const before = `import zukhruf from '@zukhruf/eslint';\nexport default [{ files: ['zukhruf/react'], settings: { name: 'zukhruf/react' } }];\n`;
  tree.write(path, before);

  await captureLogs(() => renameEslintReactConfig(tree));

  assert.equal(tree.read(path, 'utf8'), before);
});

test('react under another key of the plugin stays', async () => {
  const tree = generatorTree();
  const before = `import zukhruf from '@zukhruf/eslint';\nexport default [{ rules: zukhruf.rules['react'] }, zukhruf.react];\n`;
  tree.write(path, before);

  await captureLogs(() => renameEslintReactConfig(tree));

  assert.equal(tree.read(path, 'utf8'), before);
});

test('the community React preset @zukhruf/eslint/react stays', async () => {
  const tree = generatorTree();
  const before = `import react from '@zukhruf/eslint/react';\nexport default [...react, ...react.configs['react']];\n`;
  tree.write(path, before);

  const logs = await captureLogs(() => renameEslintReactConfig(tree));

  assert.equal(tree.read(path, 'utf8'), before);
  assert.equal(logs.info.length, 0);
});

test('a file that reads the shadcn config already is unchanged', async () => {
  const tree = generatorTree();
  tree.write(
    path,
    `import zukhruf from '@zukhruf/eslint';\nexport default [...zukhruf.configs['shadcn'], { extends: ['zukhruf/shadcn'] }];\n`,
  );
  const changed = changes(tree);

  await captureLogs(() => renameEslintReactConfig(tree));

  assert.deepEqual(changes(tree), changed);
});

test('a second run changes nothing', async () => {
  const tree = generatorTree();
  tree.write(
    path,
    `import zukhruf from '@zukhruf/eslint';\nexport default [...zukhruf.configs.react, { extends: ['zukhruf/react'] }];\n`,
  );
  const first = await captureLogs(() => renameEslintReactConfig(tree));
  const once = tree.read(path, 'utf8');

  const second = await captureLogs(() => renameEslintReactConfig(tree));

  assert.equal(tree.read(path, 'utf8'), once);
  assert.equal(first.info.length + second.info.length, 2);
});

test('only files named eslint.config change', async () => {
  const tree = generatorTree();
  const text = `import zukhruf from '@zukhruf/eslint';\nexport default [...zukhruf.configs['react']];\n`;
  tree.write('eslint.config.ts', text);
  tree.write('apps/web/lint.mjs', text);

  await captureLogs(() => renameEslintReactConfig(tree));

  assert.equal(
    tree.read('eslint.config.ts', 'utf8'),
    `import zukhruf from '@zukhruf/eslint';\nexport default [...zukhruf.configs['shadcn']];\n`,
  );
  assert.equal(tree.read('apps/web/lint.mjs', 'utf8'), text);
});
