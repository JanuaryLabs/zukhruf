import assert from 'node:assert/strict';
import { test } from 'node:test';

import { type Tree, parseJson, updateJson } from '@nx/devkit';

import { backendToday } from '../../testing/backend-today.ts';
import { fileContents, generatedFile } from '../../testing/generator-tree.ts';
import { removeTelemetry } from '../../testing/remove-telemetry.ts';
import addLocalTelemetry from './add-local-telemetry.ts';

const name = 'add-local-telemetry';
const root = 'apps/backend';
const endpoint = 'OTEL_EXPORTER_OTLP_ENDPOINT';

/** The workspace of `backendToday` as node-app 0.8.843 wrote it. */
async function before(): Promise<Tree> {
  const tree = await backendToday();
  removeTelemetry(tree);
  return tree;
}

test('an endpoint, a port and the MCP servers that a person set stay', async () => {
  const tree = await before();
  const own = `${endpoint}=https://otlp.example.com\n`;
  tree.write(`${root}/.env`, own);
  tree.write('.env', 'COMPOSE_PROFILES=backend\nTELEMETRY_MCP_PORT=29000\n');
  tree.write('.mcp.json', '{ "mcpServers": { "docs": { "command": "x" } } }');

  const { nextSteps } = await addLocalTelemetry(tree);

  assert.deepEqual(nextSteps, []);
  assert.equal(generatedFile(tree, `${root}/.env`), own);
  assert.equal(
    generatedFile(tree, '.env'),
    'COMPOSE_PROFILES=backend,telemetry\nTELEMETRY_MCP_PORT=29000\n',
  );
  assert.deepEqual(parseJson(generatedFile(tree, '.mcp.json')), {
    mcpServers: { docs: { command: 'x' } },
  });
});

test('a backend whose serve runs on the host stays as it is, with a next step', async () => {
  const tree = await before();
  updateJson(
    tree,
    `${root}/package.json`,
    (manifest: { nx: { targets: Record<string, unknown> } }) => {
      manifest.nx.targets['serve'] = { command: 'node src/server.ts' };
      return manifest;
    },
  );
  const written = fileContents(tree);

  const { nextSteps } = await addLocalTelemetry(tree);

  assert.deepEqual(fileContents(tree), written);
  assert.deepEqual(nextSteps, [
    `${name}: serve of ${root} is not "docker compose up --build --watch backend", so the backend gets no local telemetry: a process of the host does not reach http://telemetry-collector:4318. When serve runs in the stack, run npx nx g @zukhruf/nx:node-app ${root} and set ${endpoint}=http://telemetry-collector:4318 in its .env`,
  ]);
});

test('a volume telemetry-clickhouse of a person keeps the workspace as it is, with a next step', async () => {
  const tree = await before();
  tree.write(
    'compose.yml',
    `${generatedFile(tree, 'compose.yml')}
volumes:
  telemetry-clickhouse:
    name: my-clickhouse
`,
  );
  const written = fileContents(tree);

  const { nextSteps } = await addLocalTelemetry(tree);

  assert.deepEqual(fileContents(tree), written);
  assert.deepEqual(nextSteps, [
    `${name}: no backend gets the local telemetry. compose.yml cannot get the service telemetry-clickhouse, because it has a volume telemetry-clickhouse that node-app did not write. Add the service by hand, with a volume of another name.`,
  ]);
});
