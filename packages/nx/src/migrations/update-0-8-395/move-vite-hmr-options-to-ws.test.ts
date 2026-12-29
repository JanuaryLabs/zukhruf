import assert from 'node:assert/strict';
import { test } from 'node:test';

import { generatorTree } from '../../testing/generator-tree.ts';
import moveViteHmrOptionsToWs from './move-vite-hmr-options-to-ws.ts';

test('the deprecated keys of an hmr move to ws and overlay stays under hmr', async () => {
  const tree = generatorTree();
  const path = 'apps/web/vite.config.mts';
  tree.write(
    path,
    `export default {\n  server: {\n    port: 5173,\n    hmr: { clientPort: 443, protocol: 'wss', overlay: false },\n  },\n};\n`,
  );

  await moveViteHmrOptionsToWs(tree);

  assert.equal(
    tree.read(path, 'utf8'),
    `export default {\n  server: {\n    port: 5173,\n    ws: {\n      clientPort: 443,\n      protocol: 'wss',\n    },\n    hmr: {\n      overlay: false,\n    },\n  },\n};\n`,
  );
});

test('an hmr whose server already has ws stays and is named in a next step', async () => {
  const tree = generatorTree();
  const path = 'apps/web/vite.config.ts';
  const config = `export default defineConfig({\n  server: {\n    ws: { path: '/socket' },\n    hmr: { clientPort: 443 },\n  },\n});\n`;
  tree.write(path, config);

  const { nextSteps } = await moveViteHmrOptionsToWs(tree);

  assert.equal(tree.read(path, 'utf8'), config);
  assert.deepEqual(nextSteps, [
    `move-vite-hmr-options-to-ws: ${path}:4 sets server.hmr to { clientPort: 443 }, so it stays; Vite 8 marks its protocol, host, port, clientPort, path, timeout, server deprecated in favor of server.ws and @typescript-eslint/no-deprecated fails lint on them, so move them by hand.`,
  ]);
});
