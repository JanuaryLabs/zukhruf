import assert from 'node:assert/strict';
import { test } from 'node:test';

import { writeJson } from '@nx/devkit';

import { readManifest } from '../../../../testing/generated-json.ts';
import { generatorTree } from '../../../../testing/generator-tree.ts';
import nodeAppGenerator from '../../generator.ts';

test('the Dockerfile builds on the LTS image with the latest npm', async () => {
  const tree = generatorTree();

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  const dockerfile = tree.read('apps/backend/Dockerfile', 'utf-8') ?? '';
  assert.match(dockerfile, /^# @zukhruf\/nx:node-app writes this file/m);
  assert.match(dockerfile, /^FROM node:lts-alpine AS build$/m);
  assert.equal(dockerfile.split('RUN npm install -g npm@latest\n').length, 3);
  assert.match(dockerfile, /--projects @acme\/backend \\\n/);
  assert.match(dockerfile, /^USER node$/m);
  assert.ok(tree.exists('.dockerignore'));
  assert.deepEqual(
    readManifest(tree, 'apps/backend/package.json').nx.targets['docker:run'],
    { command: 'docker run --rm --publish 3000:3000 acme-backend' },
  );
});

test('the build stage installs from the lockfile and the manifest of each workspace before it copies the tree', async () => {
  const tree = generatorTree();
  writeJson(tree, 'package.json', {
    ...readManifest(tree, 'package.json'),
    workspaces: ['apps/*', 'libs/*/'],
  });

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  const dockerfile = tree.read('apps/backend/Dockerfile', 'utf-8') ?? '';
  const build = dockerfile.slice(0, dockerfile.indexOf(' AS runtime'));
  assert.match(build, /^# syntax=docker\/dockerfile:1\n/);
  const steps = build.split('\n').filter((line) => /^(?:COPY|RUN) /.test(line));
  assert.deepEqual(steps.slice(1, 5), [
    'COPY package-lock.json package.json .npmrc ./',
    'COPY --parents apps/*/package.json libs/*/package.json apps/backend/.sdk-it/package.json ./',
    'RUN npm ci --ignore-scripts',
    'COPY . .',
  ]);
});
