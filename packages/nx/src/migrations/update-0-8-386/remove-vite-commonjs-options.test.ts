import assert from 'node:assert/strict';
import { test } from 'node:test';

import { generatorTree } from '../../testing/generator-tree.ts';
import removeViteCommonjsOptions from './remove-vite-commonjs-options.ts';

test('a commonjsOptions with another value stays and is named in a next step', async () => {
  const tree = generatorTree();
  const path = 'apps/web/vite.config.ts';
  const config = `export default defineConfig({\n  build: {\n    commonjsOptions: { include: [/linked-dep/] },\n  },\n});\n`;
  tree.write(path, config);

  const { nextSteps } = await removeViteCommonjsOptions(tree);

  assert.equal(tree.read(path, 'utf8'), config);
  assert.deepEqual(nextSteps, [
    `remove-vite-commonjs-options: ${path}:3 sets build.commonjsOptions to { include: [/linked-dep/] }, so it stays; Vite 8 ignores the option and @typescript-eslint/no-deprecated fails lint on it, so remove it by hand.`,
  ]);
});
