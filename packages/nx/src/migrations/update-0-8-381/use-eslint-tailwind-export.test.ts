import '../../testing/temporary-workspace-root.ts';

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { logger, readJson, writeJson } from '@nx/devkit';

import { appPackageVersions } from '../../generators/versions.ts';
import { changes, generatorTree } from '../../testing/generator-tree.ts';
import useEslintTailwindExport from './use-eslint-tailwind-export.ts';

const path = 'apps/web/eslint.config.mjs';
const version = appPackageVersions['eslint-plugin-better-tailwindcss'];

test("configs['tailwind'] becomes the default import of @zukhruf/eslint/tailwind", async (t) => {
  const info = t.mock.method(logger, 'info', () => {});
  const tree = generatorTree();
  tree.write(
    path,
    `import zukhruf from '@zukhruf/eslint';\nimport react from '@zukhruf/eslint/react';\n\nexport default [...react, ...zukhruf.configs['shadcn'], ...zukhruf.configs['tailwind']];\n`,
  );

  await useEslintTailwindExport(tree);

  assert.equal(
    tree.read(path, 'utf8'),
    `import zukhruf from '@zukhruf/eslint';\nimport react from '@zukhruf/eslint/react';\nimport tailwind from '@zukhruf/eslint/tailwind';\n\nexport default [...react, ...zukhruf.configs['shadcn'], ...tailwind];\n`,
  );
  assert.deepEqual(
    info.mock.calls.map((call) => call.arguments[0]),
    [
      `use-eslint-tailwind-export: ${path}:4 "zukhruf.configs['tailwind']" -> "tailwind"`,
      `use-eslint-tailwind-export: ${path}:2 "" -> "\\nimport tailwind from '@zukhruf/eslint/tailwind';"`,
    ],
  );
});

test('configs with the name tailwind in double quotes becomes the import', async (t) => {
  t.mock.method(logger, 'info', () => {});
  const tree = generatorTree();
  tree.write(
    path,
    `import zukhruf from '@zukhruf/eslint';\nexport default [...zukhruf.configs['base'], ...zukhruf.configs["tailwind"]];\n`,
  );

  await useEslintTailwindExport(tree);

  assert.equal(
    tree.read(path, 'utf8'),
    `import zukhruf from '@zukhruf/eslint';\nimport tailwind from '@zukhruf/eslint/tailwind';\nexport default [...zukhruf.configs['base'], ...tailwind];\n`,
  );
});

test('a default import of @zukhruf/eslint that only read the tailwind config is replaced by the new import', async (t) => {
  t.mock.method(logger, 'info', () => {});
  const tree = generatorTree();
  tree.write(
    path,
    `import zukhruf from '@zukhruf/eslint';\nimport react from '@zukhruf/eslint/react';\nexport default [...react, ...zukhruf.configs.tailwind];\n`,
  );

  await useEslintTailwindExport(tree);

  assert.equal(
    tree.read(path, 'utf8'),
    `import tailwind from '@zukhruf/eslint/tailwind';\nimport react from '@zukhruf/eslint/react';\nexport default [...react, ...tailwind];\n`,
  );
});

test('an unread default name goes and the named bindings of its import stay', async (t) => {
  t.mock.method(logger, 'info', () => {});
  const tree = generatorTree();
  tree.write(
    path,
    `import kit, { noUnassignedImport } from '@zukhruf/eslint';\nexport default [...kit.configs['tailwind'], noUnassignedImport()];\n`,
  );

  await useEslintTailwindExport(tree);

  assert.equal(
    tree.read(path, 'utf8'),
    `import { noUnassignedImport } from '@zukhruf/eslint';\nimport tailwind from '@zukhruf/eslint/tailwind';\nexport default [...tailwind, noUnassignedImport()];\n`,
  );
});

test('the default import of @zukhruf/eslint is found by its local name', async (t) => {
  t.mock.method(logger, 'info', () => {});
  const tree = generatorTree();
  tree.write(
    path,
    `import kit from '@zukhruf/eslint';\nexport default [...kit.configs['base'], ...kit.configs['tailwind'], ...zukhruf.configs['tailwind']];\n`,
  );

  await useEslintTailwindExport(tree);

  assert.equal(
    tree.read(path, 'utf8'),
    `import kit from '@zukhruf/eslint';\nimport tailwind from '@zukhruf/eslint/tailwind';\nexport default [...kit.configs['base'], ...tailwind, ...zukhruf.configs['tailwind']];\n`,
  );
});

test("'zukhruf/tailwind' in an extends array becomes the import, and the plugin import stays", async (t) => {
  t.mock.method(logger, 'info', () => {});
  const tree = generatorTree();
  tree.write(
    path,
    `import zukhruf from '@zukhruf/eslint';\nexport default [{ plugins: { zukhruf }, extends: ['zukhruf/shadcn', "zukhruf/tailwind"] }];\n`,
  );

  await useEslintTailwindExport(tree);

  assert.equal(
    tree.read(path, 'utf8'),
    `import zukhruf from '@zukhruf/eslint';\nimport tailwind from '@zukhruf/eslint/tailwind';\nexport default [{ plugins: { zukhruf }, extends: ['zukhruf/shadcn', tailwind] }];\n`,
  );
});

test("'zukhruf/tailwind' outside an extends array stays", async (t) => {
  const info = t.mock.method(logger, 'info', () => {});
  const tree = generatorTree();
  const before = `import zukhruf from '@zukhruf/eslint';\nexport default [{ files: ['zukhruf/tailwind'], settings: { name: 'zukhruf/tailwind' } }, zukhruf.rules['tailwind']];\n`;
  tree.write(path, before);

  await useEslintTailwindExport(tree);

  assert.equal(tree.read(path, 'utf8'), before);
  assert.equal(info.mock.callCount(), 0);
});

test('an import of @zukhruf/eslint/tailwind that is there gives its local name', async (t) => {
  t.mock.method(logger, 'info', () => {});
  const tree = generatorTree();
  tree.write(
    path,
    `import zukhruf from '@zukhruf/eslint';\nimport tw from '@zukhruf/eslint/tailwind';\nexport default [...zukhruf.configs['base'], ...zukhruf.configs['tailwind']];\n`,
  );

  await useEslintTailwindExport(tree);

  assert.equal(
    tree.read(path, 'utf8'),
    `import zukhruf from '@zukhruf/eslint';\nimport tw from '@zukhruf/eslint/tailwind';\nexport default [...zukhruf.configs['base'], ...tw];\n`,
  );
});

test('a file that binds tailwind already gets the import as zukhrufTailwind', async (t) => {
  t.mock.method(logger, 'info', () => {});
  const tree = generatorTree();
  tree.write(
    path,
    `import zukhruf from '@zukhruf/eslint';\nimport tailwind from 'eslint-plugin-tailwindcss';\nexport default [...zukhruf.configs['base'], ...zukhruf.configs.tailwind, tailwind];\n`,
  );

  await useEslintTailwindExport(tree);

  assert.equal(
    tree.read(path, 'utf8'),
    `import zukhruf from '@zukhruf/eslint';\nimport tailwind from 'eslint-plugin-tailwindcss';\nimport zukhrufTailwind from '@zukhruf/eslint/tailwind';\nexport default [...zukhruf.configs['base'], ...zukhrufTailwind, tailwind];\n`,
  );
});

test('each package.json that declares @zukhruf/eslint gets eslint-plugin-better-tailwindcss in devDependencies', async (t) => {
  const info = t.mock.method(logger, 'info', () => {});
  const tree = generatorTree();
  writeJson(tree, 'package.json', {
    name: 'repo',
    devDependencies: { '@zukhruf/eslint': '0.8.381' },
  });
  writeJson(tree, 'apps/web/package.json', {
    name: 'web',
    dependencies: { '@zukhruf/eslint': '0.8.381' },
  });
  writeJson(tree, 'apps/api/package.json', { name: 'api' });
  tree.write(
    path,
    `import zukhruf from '@zukhruf/eslint';\nexport default [...zukhruf.configs['base'], ...zukhruf.configs['tailwind']];\n`,
  );

  await useEslintTailwindExport(tree);

  assert.deepEqual(readJson(tree, 'package.json').devDependencies, {
    '@zukhruf/eslint': '0.8.381',
    'eslint-plugin-better-tailwindcss': version,
  });
  assert.deepEqual(readJson(tree, 'apps/web/package.json').devDependencies, {
    'eslint-plugin-better-tailwindcss': version,
  });
  assert.deepEqual(readJson(tree, 'apps/api/package.json'), { name: 'api' });
  assert.deepEqual(
    info.mock.calls
      .map((call) => String(call.arguments[0]))
      .filter((message) => message.includes('package.json'))
      .toSorted(),
    [
      `use-eslint-tailwind-export: apps/web/package.json devDependencies eslint-plugin-better-tailwindcss ${version}; run npm install`,
      `use-eslint-tailwind-export: package.json devDependencies eslint-plugin-better-tailwindcss ${version}; run npm install`,
    ],
  );
});

test('a package.json that declares eslint-plugin-better-tailwindcss keeps its version', async (t) => {
  t.mock.method(logger, 'info', () => {});
  const tree = generatorTree();
  const manifest = {
    name: 'repo',
    devDependencies: {
      '@zukhruf/eslint': '0.8.381',
      'eslint-plugin-better-tailwindcss': '4.10.0',
    },
  };
  writeJson(tree, 'package.json', manifest);
  tree.write(
    path,
    `import zukhruf from '@zukhruf/eslint';\nexport default [...zukhruf.configs['base'], ...zukhruf.configs['tailwind']];\n`,
  );

  await useEslintTailwindExport(tree);

  assert.deepEqual(readJson(tree, 'package.json'), manifest);
});

test('a repo whose configs read no tailwind config changes nothing', async (t) => {
  t.mock.method(logger, 'info', () => {});
  const tree = generatorTree();
  writeJson(tree, 'package.json', {
    name: 'repo',
    devDependencies: { '@zukhruf/eslint': '0.8.381' },
  });
  tree.write(
    path,
    `import zukhruf from '@zukhruf/eslint';\nexport default [...zukhruf.configs['shadcn'], { extends: ['zukhruf/shadcn'] }];\n`,
  );
  const changed = changes(tree);

  await useEslintTailwindExport(tree);

  assert.deepEqual(changes(tree), changed);
});

test('a second run changes nothing', async (t) => {
  const info = t.mock.method(logger, 'info', () => {});
  const tree = generatorTree();
  writeJson(tree, 'package.json', {
    name: 'repo',
    devDependencies: { '@zukhruf/eslint': '0.8.381' },
  });
  tree.write(
    path,
    `import zukhruf from '@zukhruf/eslint';\nexport default [...zukhruf.configs.tailwind, { plugins: { zukhruf }, extends: ['zukhruf/tailwind'] }];\n`,
  );
  await useEslintTailwindExport(tree);
  const once = changes(tree);
  const logged = info.mock.callCount();

  await useEslintTailwindExport(tree);

  assert.deepEqual(changes(tree), once);
  assert.equal(info.mock.callCount(), logged);
});

test('only files named eslint.config change', async (t) => {
  t.mock.method(logger, 'info', () => {});
  const tree = generatorTree();
  const text = `import zukhruf from '@zukhruf/eslint';\nexport default [...zukhruf.configs['base'], ...zukhruf.configs['tailwind']];\n`;
  tree.write('eslint.config.ts', text);
  tree.write('apps/web/lint.mjs', text);

  await useEslintTailwindExport(tree);

  assert.equal(
    tree.read('eslint.config.ts', 'utf8'),
    `import zukhruf from '@zukhruf/eslint';\nimport tailwind from '@zukhruf/eslint/tailwind';\nexport default [...zukhruf.configs['base'], ...tailwind];\n`,
  );
  assert.equal(tree.read('apps/web/lint.mjs', 'utf8'), text);
});

test('a CommonJS config is logged for a hand edit and left', async (t) => {
  t.mock.method(logger, 'info', () => {});
  const warn = t.mock.method(logger, 'warn', () => {});
  const tree = generatorTree();
  const text = `const zukhruf = require('@zukhruf/eslint');\nmodule.exports = [{ plugins: { zukhruf }, extends: ['zukhruf/tailwind'] }];\n`;
  tree.write('eslint.config.cjs', text);

  await useEslintTailwindExport(tree);

  assert.equal(tree.read('eslint.config.cjs', 'utf8'), text);
  assert.deepEqual(
    warn.mock.calls.map((call) => call.arguments[0]),
    [
      `use-eslint-tailwind-export: eslint.config.cjs is CommonJS: import @zukhruf/eslint/tailwind and spread it in place of 'zukhruf/tailwind' by hand`,
    ],
  );
});
