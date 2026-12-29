import assert from 'node:assert/strict';
import { test } from 'node:test';

import { type Tree, updateJson } from '@nx/devkit';
import { parse } from 'yaml';

import { asRecord } from '../../generators/compose.ts';
import { backendToday } from '../../testing/backend-today.ts';
import { readManifest } from '../../testing/generated-json.ts';
import { generatedFile } from '../../testing/generator-tree.ts';
import { removeTelemetry } from '../../testing/remove-telemetry.ts';
import { restoreHostServe } from '../../testing/restore-host-serve.ts';
import { restoreServeWithoutPull } from '../../testing/restore-serve-without-pull.ts';
import serveBackendsInCompose from './serve-backends-in-compose.ts';

const name = 'serve-backends-in-compose';
const root = 'apps/backend';
const manifestPath = `${root}/package.json`;

/** The workspace of `backendToday` as node-app 0.8.843 wrote it. */
async function release(): Promise<Tree> {
  const tree = await backendToday();
  removeTelemetry(tree);
  restoreServeWithoutPull(tree);
  return tree;
}

/** The workspace of `backendToday` as node-app 0.8.841 wrote it. */
async function before(): Promise<Tree> {
  const tree = await backendToday();
  restoreServeWithoutPull(tree);
  restoreHostServe(tree);
  return tree;
}

const changeTargets = (tree: Tree, targets: Record<string, unknown>) => {
  updateJson(tree, manifestPath, (manifest: { nx: { targets: object } }) => {
    Object.assign(manifest.nx.targets, targets);
    return manifest;
  });
};

test('the root env files and compose.yml keep the values, services and comments of a person', async () => {
  const tree = await before();
  tree.write('.env', 'COMPOSE_PROFILES=database\nBACKEND_PORT=9999\n');
  const database =
    '  # Ours too.\n  database:\n    image: postgres\n    environment: *shared\n';
  tree.write(
    'compose.yml',
    generatedFile(tree, 'compose.yml')
      .replace('    ports:\n', '    # Ours.\n    ports:\n')
      .replace('    build:\n', '    # The image.\n    build:\n')
      .replace('      args:\n', '      # Its commit.\n      args:\n')
      .replace('    environment:\n', '    environment: &shared\n')
      .concat(database),
  );

  const { nextSteps } = await serveBackendsInCompose(tree);

  assert.deepEqual(nextSteps, []);
  assert.equal(
    generatedFile(tree, '.env'),
    'COMPOSE_PROFILES=database,backend\nBACKEND_PORT=9999\nBACKEND_WATCH=true\n',
  );
  assert.equal(
    generatedFile(tree, 'compose.yml'),
    generatedFile(await release(), 'compose.yml')
      .replace('    ports:\n', '    # Ours.\n    ports:\n')
      .replace('    build:\n', '    # The image.\n    build:\n')
      .replace('      args:\n', '      # Its commit.\n      args:\n')
      .replace('    environment:\n', '    environment: &shared\n')
      .concat(database),
  );
});

const services = async () => {
  const text = generatedFile(await release(), 'compose.yml');
  return `, ${JSON.stringify(asRecord(parse(text))?.['services'])}`;
};

test('a backend that has a serve target of its own keeps its serve on the host, and its docker targets while no service builds its image: 0', async () => {
  const change = 'has a serve target of its own';
  const make = (tree: Tree) => {
    changeTargets(tree, {
      serve: { options: { env: { NODE_ENV: 'production', FLAG: '1' } } },
    });
  };
  const tree = await before();
  make(tree);
  const compose = generatedFile(tree, 'compose.yml');
  const example = generatedFile(tree, `${root}/.env.example`);
  const { targets } = readManifest(tree, manifestPath).nx;

  const { nextSteps } = await serveBackendsInCompose(tree);

  assert.equal(generatedFile(tree, 'compose.yml'), compose);
  assert.equal(generatedFile(tree, `${root}/.env.example`), example);
  const moved = readManifest(tree, manifestPath).nx.targets;
  assert.deepEqual(moved.serve, targets.serve);
  assert.equal(moved['docker:build'], undefined);
  assert.equal(
    generatedFile(tree, `${root}/Dockerfile`).includes('docker:build'),
    false,
  );
  assert.equal(tree.exists('.env'), false);
  assert.deepEqual(nextSteps, [
    `${name}: ${root} ${change}, so its serve stays on the host. By hand: give compose.yml the services of a new node-app${await services()}, the root .env the switches, and serve the command "docker compose up --build --watch backend"`,
  ]);
});

test('a docker target that a person changed stays, with a next step, and the other one goes', async () => {
  const tree = await before();
  const own = { command: 'docker build --tag ours .' };
  changeTargets(tree, { 'docker:build': own });

  const { nextSteps } = await serveBackendsInCompose(tree);

  const { targets } = readManifest(tree, manifestPath).nx;
  assert.deepEqual(targets['docker:build'], own);
  assert.equal(targets['docker:run'], undefined);
  assert.match(
    generatedFile(tree, `${root}/Dockerfile`),
    /: `nx run @acme\/backend:docker:build`\.$/m,
  );
  assert.deepEqual(nextSteps, [
    `${name}: the target docker:build of ${manifestPath} is not the one node-app wrote, so it stays. docker compose builds and starts the image: remove the target when nothing else needs it`,
  ]);
});
