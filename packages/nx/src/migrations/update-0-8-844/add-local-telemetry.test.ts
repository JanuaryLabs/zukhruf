import assert from 'node:assert/strict';

import { type Tree, parseJson, updateJson } from '@nx/devkit';

import { test } from '@zukhruf/parameterized-test';

import { backendAlone, backendToday } from '../../testing/backend-today.ts';
import { fileContents, generatedFile } from '../../testing/generator-tree.ts';
import { removeTelemetry } from '../../testing/remove-telemetry.ts';
import { replaceIn } from '../../testing/replace-in.ts';
import addLocalTelemetry from './add-local-telemetry.ts';

const name = 'add-local-telemetry';
const root = 'apps/backend';
const endpoint = 'OTEL_EXPORTER_OTLP_ENDPOINT';

/** The workspace of `backendToday` as node-app 0.8.843 wrote it. */
async function before(bundler?: 'esbuild' | 'none'): Promise<Tree> {
  const tree = await backendToday(backendAlone, bundler);
  removeTelemetry(tree);
  return tree;
}

void test.each(['esbuild', 'none'] as const, (bundler) =>
  test(`a backend of --bundler=${bundler} ends as a fresh one, and a second run writes nothing`, async () => {
    const tree = await before(bundler);
    assert.doesNotMatch(generatedFile(tree, 'compose.yml'), /telemetry/);

    const first = await addLocalTelemetry(tree);
    const migrated = fileContents(tree);
    const second = await addLocalTelemetry(tree);

    // The migration draw-host-ports then gives the two servers their ports.
    const fresh = await backendToday(backendAlone, bundler);
    fresh.delete('.mcp.json');
    for (const path of ['.env.example', '.env'])
      fresh.write(
        path,
        generatedFile(fresh, path).replace(
          /^TELEMETRY_(?:MCP|UI)_PORT=.*\n/gm,
          '',
        ),
      );
    assert.deepEqual(migrated, fileContents(fresh));
    assert.deepEqual(first, { nextSteps: [] });
    assert.deepEqual(second, { nextSteps: [] });
    assert.deepEqual(fileContents(tree), migrated);
  }),
);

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

test('env files that lost the lines of node-app get the endpoint at their end, and a missing .env stays missing', async () => {
  const tree = await before();
  tree.write(`${root}/.env.example`, 'PORT=3000\n');
  tree.delete(`${root}/.env`);

  await addLocalTelemetry(tree);

  assert.equal(
    generatedFile(tree, `${root}/.env.example`),
    `PORT=3000\n${endpoint}=http://telemetry-collector:4318\n`,
  );
  assert.equal(tree.exists(`${root}/.env`), false);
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

void test.each(
  [
    { command: 'docker compose up --build --watch backend', served: true },
    {
      command: 'docker compose up --build --watch backend issuer-loopback',
      served: true,
    },
    {
      command: 'docker compose up --build --watch issuer-loopback backend',
      served: true,
    },
    {
      command: 'docker compose --profile issuer up --build --watch backend',
      served: true,
    },
    { command: 'docker compose up --build --watch issuer', served: false },
    {
      command: 'docker compose --profile backend up --watch issuer',
      served: false,
    },
    { command: 'docker compose up --attach backend issuer', served: false },
    { command: 'docker compose logs backend', served: false },
  ],
  ({ command, served }) =>
    test(`a backend with the serve "${command}" ${served ? 'sends its telemetry to the collector' : 'gets a next step'}`, async () => {
      const tree = await before();
      updateJson(
        tree,
        `${root}/package.json`,
        (manifest: { nx: { targets: Record<string, unknown> } }) => {
          manifest.nx.targets['serve'] = { command };
          return manifest;
        },
      );

      const { nextSteps } = await addLocalTelemetry(tree);

      assert.equal(nextSteps.length, served ? 0 : 1);
      assert.equal(
        generatedFile(tree, `${root}/.env`).includes(
          `\n${endpoint}=http://telemetry-collector:4318\n`,
        ),
        served,
      );
    }),
);

test('a compose.yml that cannot be edited keeps the workspace as it is, with a next step', async () => {
  const tree = await before();
  tree.write(
    'compose.yml',
    `${generatedFile(tree, 'compose.yml')}---\nservices: {}\n`,
  );
  const written = fileContents(tree);

  const { nextSteps } = await addLocalTelemetry(tree);

  assert.deepEqual(fileContents(tree), written);
  assert.deepEqual(nextSteps, [
    `${name}: no backend gets the local telemetry. compose.yml cannot get the service telemetry-clickhouse, because it has 2 YAML documents. Add the service by hand.`,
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

test('a service whose depends_on is a list stays, and a next step has the keys and the endpoint', async () => {
  const tree = await before();
  tree.write(
    'compose.yml',
    generatedFile(tree, 'compose.yml').replace(
      '    ports:\n',
      '    depends_on: [redis]\n    ports:\n',
    ),
  );
  const env = generatedFile(tree, `${root}/.env`);

  const { nextSteps } = await addLocalTelemetry(tree);

  assert.match(
    generatedFile(tree, 'compose.yml'),
    /^ {4}depends_on: \[redis\]$/m,
  );
  assert.equal(generatedFile(tree, `${root}/.env`), env);
  assert.equal(nextSteps.length, 1);
  assert.match(
    nextSteps[0] ?? '',
    /^add-local-telemetry: compose\.yml has no service backend as node-app writes it .*"telemetry-mcp":.*, and set OTEL_EXPORTER_OTLP_ENDPOINT=http:\/\/telemetry-collector:4318 in apps\/backend\/\.env\.example and \.env$/,
  );
});

test('the lines around the endpoint that a person wrote stay', async () => {
  const tree = await before();
  replaceIn(tree, '.env', [
    [
      '# The headers that it asks for',
      '# Ours.\n# The headers that it asks for',
    ],
  ]);
  const expected = await backendToday();
  replaceIn(expected, '.env', [
    [
      '# The headers that it asks for',
      '# Ours.\n# The headers that it asks for',
    ],
  ]);

  await addLocalTelemetry(tree);

  assert.equal(
    generatedFile(tree, `${root}/.env`),
    generatedFile(expected, `${root}/.env`),
  );
});
