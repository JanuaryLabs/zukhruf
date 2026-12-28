import assert from 'node:assert/strict';
import { test } from 'node:test';

import { updateJson, writeJson } from '@nx/devkit';

import { readManifest } from '../../../../testing/generated-json.ts';
import { generatorTree } from '../../../../testing/generator-tree.ts';
import nodeAppGenerator from '../../generator.ts';

test('the Dockerfile builds on the LTS image with the latest npm', async () => {
  const tree = generatorTree();

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  const dockerfile = tree.read('apps/backend/Dockerfile', 'utf-8') ?? '';
  assert.match(dockerfile, /^# @zukhruf\/nx:node-app writes this file/m);
  assert.match(dockerfile, /^FROM node:lts-alpine AS base$/m);
  assert.equal(dockerfile.split('RUN npm install -g npm@latest\n').length, 2);
  assert.match(dockerfile, /--projects @acme\/backend$/m);
  assert.match(dockerfile, /^USER node$/m);
  assert.ok(tree.exists('.dockerignore'));
});

test('both installs run from the root lockfile and the manifest of each workspace, before the tree is copied, and the one for the image takes only what the backend runs', async () => {
  const tree = generatorTree();
  writeJson(tree, 'package.json', {
    ...readManifest(tree, 'package.json'),
    workspaces: ['apps/*', 'libs/*/'],
  });

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  const dockerfile = tree.read('apps/backend/Dockerfile', 'utf-8') ?? '';
  assert.match(dockerfile, /^# syntax=docker\/dockerfile:1\n/);
  const steps = dockerfile
    .replaceAll(/ \\\n +/g, ' ')
    .split('\n')
    .filter((line) => /^(?:FROM|COPY|RUN) /.test(line));
  assert.deepEqual(steps, [
    'FROM node:lts-alpine AS base',
    'FROM base AS manifests',
    'RUN npm install -g npm@latest',
    'COPY package-lock.json package.json .npmrc ./',
    'COPY --parents apps/*/package.json libs/*/package.json apps/backend/.sdk-it/package.json ./',
    'FROM manifests AS dependencies',
    'RUN npm pkg delete devDependencies --workspaces --include-workspace-root && npm ci --omit=dev --ignore-scripts --workspace @acme/backend',
    'FROM manifests AS source',
    'RUN npm ci --ignore-scripts',
    'COPY . .',
    'FROM source AS watch',
    'RUN NODE_ENV=production npx nx run @acme/backend:build-deps',
    'FROM source AS build',
    'RUN NODE_ENV=production npx nx run-many --targets build --configuration production --projects @acme/backend',
    'FROM base AS runtime',
    'COPY --from=dependencies /workspace ./',
    'COPY --from=build /workspace/apps/backend/dist ./apps/backend/dist',
  ]);
});

test('the one health check is in the stage that the image and the stage of a laptop start from', async () => {
  const tree = generatorTree();

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  const dockerfile = tree.read('apps/backend/Dockerfile', 'utf-8') ?? '';
  assert.deepEqual(
    dockerfile.match(/^(?:FROM|HEALTHCHECK)(?: \S+ AS \S+)?/gm),
    [
      'FROM node:lts-alpine AS base',
      'HEALTHCHECK',
      'FROM base AS manifests',
      'FROM manifests AS dependencies',
      'FROM manifests AS source',
      'FROM source AS watch',
      'FROM source AS build',
      'FROM base AS runtime',
    ],
  );
  assert.match(dockerfile, /HEALTHCHECK .*\n.* \+ '\/api\/healthz'\)/);
});

test('npm gets the package name of a backend to which Nx gives another name', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  updateJson(tree, 'apps/backend/package.json', (manifest: { nx: object }) => ({
    ...manifest,
    nx: { ...manifest.nx, name: 'api' },
  }));

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  const dockerfile = tree.read('apps/backend/Dockerfile', 'utf-8') ?? '';
  assert.match(dockerfile, / --workspace @acme\/backend$/m);
  assert.match(dockerfile, / --projects api$/m);
});
