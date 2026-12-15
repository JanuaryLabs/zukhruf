import assert from 'node:assert/strict';
import { test } from 'node:test';

import { generatorTree } from '../../testing/generator-tree.ts';
import { captureLogs } from '../../testing/logger.ts';
import moveViteHmrOptionsToWs from './move-vite-hmr-options-to-ws.ts';

test('the hmr the react-app generator wrote becomes server.ws, with its formatting', async () => {
  const tree = generatorTree();
  const path = 'apps/web/vite.config.ts';
  tree.write(
    path,
    `export default defineConfig(({ mode }) => {\n  const underPortless = Boolean(process.env.PORTLESS_URL);\n  return {\n    server: {\n      allowedHosts: ['.localhost'],\n      hmr: underPortless ? { clientPort: 443, protocol: 'wss' } : undefined,\n      forwardConsole: { logLevels: ['error'] },\n    },\n  };\n});\n`,
  );

  const logs = await captureLogs(() => moveViteHmrOptionsToWs(tree));

  assert.equal(
    tree.read(path, 'utf8'),
    `export default defineConfig(({ mode }) => {\n  const underPortless = Boolean(process.env.PORTLESS_URL);\n  return {\n    server: {\n      allowedHosts: ['.localhost'],\n      ws: underPortless ? { clientPort: 443, protocol: 'wss' } : undefined,\n      forwardConsole: { logLevels: ['error'] },\n    },\n  };\n});\n`,
  );
  assert.deepEqual(
    logs.info.map(([message]) => message),
    [
      `move-vite-hmr-options-to-ws: ${path}:6 moved clientPort, protocol from server.hmr to server.ws`,
    ],
  );
});

test('the deprecated keys of an hmr move to ws and overlay stays under hmr', async () => {
  const tree = generatorTree();
  const path = 'apps/web/vite.config.mts';
  tree.write(
    path,
    `export default {\n  server: {\n    port: 5173,\n    hmr: { clientPort: 443, protocol: 'wss', overlay: false },\n  },\n};\n`,
  );

  await captureLogs(() => moveViteHmrOptionsToWs(tree));

  assert.equal(
    tree.read(path, 'utf8'),
    `export default {\n  server: {\n    port: 5173,\n    ws: {\n      clientPort: 443,\n      protocol: 'wss',\n    },\n    hmr: {\n      overlay: false,\n    },\n  },\n};\n`,
  );
});

test('an hmr object with only deprecated keys is renamed ws', async () => {
  const tree = generatorTree();
  const path = 'apps/web/vite.config.js';
  tree.write(
    path,
    `export default {\n  server: {\n    hmr: {\n      host: 'example.test',\n      path: '/socket',\n    },\n  },\n};\n`,
  );

  await captureLogs(() => moveViteHmrOptionsToWs(tree));

  assert.equal(
    tree.read(path, 'utf8'),
    `export default {\n  server: {\n    ws: {\n      host: 'example.test',\n      path: '/socket',\n    },\n  },\n};\n`,
  );
});

test('a vite.config with no hmr stays as it is', async () => {
  const tree = generatorTree();
  const path = 'apps/web/vite.config.ts';
  const config = `export default defineConfig({\n  server: { port: 5173, host: 'localhost' },\n});\n`;
  tree.write(path, config);

  const logs = await captureLogs(() => moveViteHmrOptionsToWs(tree));

  assert.equal(tree.read(path, 'utf8'), config);
  assert.equal(logs.info.length + logs.warn.length, 0);
});

test('a vite.config already on server.ws stays as it is', async () => {
  const tree = generatorTree();
  const path = 'apps/web/vite.config.ts';
  const config = `export default defineConfig({\n  server: {\n    ws: { clientPort: 443, protocol: 'wss' },\n    hmr: { overlay: false },\n  },\n});\n`;
  tree.write(path, config);

  const logs = await captureLogs(() => moveViteHmrOptionsToWs(tree));

  assert.equal(tree.read(path, 'utf8'), config);
  assert.equal(logs.info.length + logs.warn.length, 0);
});

test('an hmr whose server already has ws stays and is logged', async () => {
  const tree = generatorTree();
  const path = 'apps/web/vite.config.ts';
  const config = `export default defineConfig({\n  server: {\n    ws: { path: '/socket' },\n    hmr: { clientPort: 443 },\n  },\n});\n`;
  tree.write(path, config);

  const logs = await captureLogs(() => moveViteHmrOptionsToWs(tree));

  assert.equal(tree.read(path, 'utf8'), config);
  assert.deepEqual(
    logs.warn.map(([message]) => message),
    [
      `move-vite-hmr-options-to-ws: ${path}:4 sets server.hmr to { clientPort: 443 }, so it stays; Vite 8 marks its protocol, host, port, clientPort, path, timeout, server deprecated in favor of server.ws and @typescript-eslint/no-deprecated fails lint on them, so move them by hand.`,
    ],
  );
});
