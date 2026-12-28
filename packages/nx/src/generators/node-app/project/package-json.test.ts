import assert from 'node:assert/strict';
import { test } from 'node:test';

import { updateJson } from '@nx/devkit';

import { readManifest } from '../../../testing/generated-json.ts';
import { generatorTree } from '../../../testing/generator-tree.ts';
import prismaGenerator from '../../prisma/generator.ts';
import { appPackageVersions, zukhrufVersion } from '../../versions.ts';
import nodeAppGenerator from '../generator.ts';

test('the manifest comes from the app and the workspace scope, and portless names the app by the stack', async () => {
  const tree = generatorTree('@meddit/source');

  await nodeAppGenerator(tree, { directory: 'apps/backend', port: 8080 });

  const packageJson = readManifest(tree, 'apps/backend/package.json');
  assert.equal(packageJson.name, '@meddit/backend');
  assert.equal(packageJson.type, 'module');
  // @zukhruf/eslint reads it to tell a bundled app from a library.
  assert.equal(packageJson.nx.projectType, 'application');
  assert.deepEqual(packageJson.dependencies, {
    '@hono/node-server': appPackageVersions['@hono/node-server'],
    '@hono/otel': appPackageVersions['@hono/otel'],
    '@opentelemetry/api': appPackageVersions['@opentelemetry/api'],
    '@opentelemetry/exporter-trace-otlp-http': '0.303.0',
    '@opentelemetry/exporter-trace-otlp-proto': '0.303.0',
    '@opentelemetry/instrumentation-runtime-node':
      appPackageVersions['@opentelemetry/instrumentation-runtime-node'],
    '@opentelemetry/sdk-node': appPackageVersions['@opentelemetry/sdk-node'],
    '@opentelemetry/sdk-trace': '3.2.0',
    '@opentelemetry/semantic-conventions':
      appPackageVersions['@opentelemetry/semantic-conventions'],
    '@sdk-it/hono': appPackageVersions['@sdk-it/hono'],
    '@zukhruf/async': zukhrufVersion,
    '@zukhruf/evlog': zukhrufVersion,
    '@zukhruf/shutdown': zukhrufVersion,
    evlog: appPackageVersions.evlog,
    hono: appPackageVersions.hono,
    zod: appPackageVersions.zod,
  });
  assert.deepEqual(packageJson.devDependencies, {
    '@zukhruf/compose-stack': zukhrufVersion,
    '@zukhruf/docker': zukhrufVersion,
    '@zukhruf/docker-reaper': zukhrufVersion,
    '@zukhruf/fs': zukhrufVersion,
  });
  assert.deepEqual(packageJson.nx.targets.serve, {
    command: 'docker compose up --build --watch backend',
    dependsOn: ['pull-base-image', '...'],
  });
  assert.deepEqual(packageJson.nx.targets['pull-base-image'], {
    command:
      'docker pull node:lts-alpine || echo "The registry did not give node:lts-alpine, so serve builds on the one that this machine has."',
  });
  assert.deepEqual(packageJson.nx.targets.portless, {
    command: 'portless compose up --build --watch backend',
    dependsOn: ['pull-base-image', '...'],
  });
  assert.match(
    tree.read('apps/backend/.env.example', 'utf-8') ?? '',
    /^PORT=3000$/m,
  );
  assert.match(
    tree.read('apps/backend/src/env.ts', 'utf-8') ?? '',
    /default\('3000'\)/,
  );
  assert.match(
    tree.read('apps/backend/Dockerfile', 'utf-8') ?? '',
    /^EXPOSE 3000$/m,
  );
});

test('node-app run again on a backend that prisma wired keeps the ^up of its serve and its portless target', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  await prismaGenerator(tree, {
    directory: 'packages/db',
    backend: 'apps/backend',
  });

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  const { serve, portless } = readManifest(tree, 'apps/backend/package.json').nx
    .targets;
  assert.deepEqual(serve, {
    command: 'docker compose up --build --watch backend',
    dependsOn: ['pull-base-image', '...', '^up'],
  });
  assert.deepEqual(portless, {
    command: 'portless compose up --build --watch backend',
    dependsOn: ['pull-base-image', '...', '^up'],
  });
});

test('node-app run again keeps a serve that a person moved to this machine, and gives it no portless target', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  const path = 'apps/backend/package.json';
  const serve = { command: 'node src/server.ts' };
  updateJson(tree, path, (manifest: { nx: { targets: object } }) => {
    Object.assign(manifest.nx.targets, { serve });
    Reflect.deleteProperty(manifest.nx.targets, 'portless');
    return manifest;
  });

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  const { targets } = readManifest(tree, path).nx;
  assert.deepEqual(targets.serve, serve);
  assert.equal(targets.portless, undefined);
});

test('a new app has no target that builds or starts its image with docker', async () => {
  const tree = generatorTree();

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  const { targets } = readManifest(tree, 'apps/backend/package.json').nx;
  assert.deepEqual(Object.keys(targets).toSorted(), [
    'build',
    'build-deps',
    'portless',
    'pull-base-image',
    'serve',
  ]);
});
