import assert from 'node:assert/strict';
import { test } from 'node:test';

import { generatorTree } from '../../testing/generator-tree.ts';
import { captureLogs } from '../../testing/logger.ts';
import removeViteCommonjsOptions from './remove-vite-commonjs-options.ts';

test('the commonjsOptions the generators wrote leaves the build of vite.config.ts', async () => {
  const tree = generatorTree();
  const path = 'packages/ui/vite.config.ts';
  tree.write(
    path,
    `export default defineConfig(() => ({\n  build: {\n    outDir: './dist',\n    sourcemap: true,\n    commonjsOptions: { transformMixedEsModules: true },\n    lib: {\n      entry: 'src/index.ts',\n    },\n  },\n}));\n`,
  );

  const logs = await captureLogs(() => removeViteCommonjsOptions(tree));

  assert.equal(
    tree.read(path, 'utf8'),
    `export default defineConfig(() => ({\n  build: {\n    outDir: './dist',\n    sourcemap: true,\n    lib: {\n      entry: 'src/index.ts',\n    },\n  },\n}));\n`,
  );
  assert.deepEqual(
    logs.info.map(([message]) => message),
    [
      `remove-vite-commonjs-options: ${path}:5 removed "commonjsOptions: { transformMixedEsModules: true }"`,
    ],
  );
});

test('the commonjsOptions leaves the build of a vite.config.mts', async () => {
  const tree = generatorTree();
  const path = 'packages/dashboard-client/vite.config.mts';
  tree.write(
    path,
    `export default defineConfig(({ mode }) => {\n  return {\n    build: {\n      emptyOutDir: true,\n      commonjsOptions: { transformMixedEsModules: true },\n    },\n  };\n});\n`,
  );

  await captureLogs(() => removeViteCommonjsOptions(tree));

  assert.equal(
    tree.read(path, 'utf8'),
    `export default defineConfig(({ mode }) => {\n  return {\n    build: {\n      emptyOutDir: true,\n    },\n  };\n});\n`,
  );
});

test('the commonjsOptions leaves a build that it opens, with its comma and its line', async () => {
  const tree = generatorTree();
  const path = 'apps/web/vite.config.js';
  tree.write(
    path,
    `export default {\n  build: {\n    commonjsOptions: { transformMixedEsModules: true },\n    outDir: './dist',\n  },\n};\n`,
  );

  await captureLogs(() => removeViteCommonjsOptions(tree));

  assert.equal(
    tree.read(path, 'utf8'),
    `export default {\n  build: {\n    outDir: './dist',\n  },\n};\n`,
  );
});

test('a vite.config without commonjsOptions stays as it is', async () => {
  const tree = generatorTree();
  const path = 'apps/web/vite.config.ts';
  const config = `export default defineConfig({\n  build: { outDir: './dist', sourcemap: true },\n});\n`;
  tree.write(path, config);

  const logs = await captureLogs(() => removeViteCommonjsOptions(tree));

  assert.equal(tree.read(path, 'utf8'), config);
  assert.equal(logs.info.length + logs.warn.length, 0);
});

test('a commonjsOptions with another value stays and is logged', async () => {
  const tree = generatorTree();
  const path = 'apps/web/vite.config.ts';
  const config = `export default defineConfig({\n  build: {\n    commonjsOptions: { include: [/linked-dep/] },\n  },\n});\n`;
  tree.write(path, config);

  const logs = await captureLogs(() => removeViteCommonjsOptions(tree));

  assert.equal(tree.read(path, 'utf8'), config);
  assert.deepEqual(
    logs.warn.map(([message]) => message),
    [
      `remove-vite-commonjs-options: ${path}:3 sets build.commonjsOptions to { include: [/linked-dep/] }, so it stays; Vite 8 ignores the option and @typescript-eslint/no-deprecated fails lint on it, so remove it by hand.`,
    ],
  );
});
