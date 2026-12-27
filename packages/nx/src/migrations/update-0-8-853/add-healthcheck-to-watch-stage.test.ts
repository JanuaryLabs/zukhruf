import assert from 'node:assert/strict';

import type { Tree } from '@nx/devkit';

import { test } from '@zukhruf/parameterized-test';

import {
  baseStage,
  healthcheckLines,
} from '../../generators/node-app/server-build/build-stages.ts';
import pairGenerator from '../../generators/pair/generator.ts';
import reactAppGenerator from '../../generators/react-app/generator.ts';
import { backendAlone, backendToday } from '../../testing/backend-today.ts';
import { fileContents, generatedFile } from '../../testing/generator-tree.ts';
import { replaceIn, replaceText } from '../../testing/replace-in.ts';
import addHealthcheckToWatchStage from './add-healthcheck-to-watch-stage.ts';

const path = 'apps/backend/Dockerfile';
const step = `add-healthcheck-to-watch-stage: ${path} is not the one node-app wrote, so it stays, and its stage watch has no health check, which docker compose up --wait backend needs on a laptop. By hand: give the stage watch the HEALTHCHECK of your last stage. node-app wrote it as
# No \`\${}\` so /bin/sh never sees a substitution; terminus answers /healthz.
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \\
  CMD node -e "fetch('http://127.0.0.1:' + process.env.PORT + '/healthz').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"`;

/** Brings the Dockerfile of --bundler=esbuild back to the one of 0.8.851. */
function restoreStages(tree: Tree): void {
  replaceIn(tree, 'Dockerfile', [
    [
      `${baseStage}\nFROM base AS manifests\n`,
      'FROM node:lts-alpine AS manifests\n',
    ],
    ['FROM base AS runtime\n', 'FROM node:lts-alpine AS runtime\n'],
    ['EXPOSE 3000\n', `EXPOSE 3000\n${healthcheckLines}`],
  ]);
}

const paired = async (tree: Tree) => {
  await reactAppGenerator(tree, { directory: 'apps/web' });
  await pairGenerator(tree, { api: 'apps/backend', web: 'apps/web' });
};

void test.each(
  [
    { of: 'a backend', stack: backendAlone },
    { of: 'a backend with a web app', stack: paired },
  ],
  ({ of, stack }) =>
    test(`the Dockerfile of ${of} of 0.8.851 becomes the one of a fresh workspace, and a second run changes nothing`, async () => {
      const tree = await backendToday(stack);
      const fresh = fileContents(tree);
      restoreStages(tree);

      const first = await addHealthcheckToWatchStage(tree);
      const migrated = fileContents(tree);
      const second = await addHealthcheckToWatchStage(tree);

      assert.deepEqual(first.nextSteps, []);
      assert.deepEqual(migrated, fresh);
      assert.deepEqual(second.nextSteps, []);
      assert.deepEqual(fileContents(tree), migrated);
    }),
);

test('a line that a person added to a stage stays', async () => {
  const tree = await backendToday();
  restoreStages(tree);
  replaceIn(tree, 'Dockerfile', [
    ['USER node\n', 'RUN apk add --no-cache ffmpeg\nUSER node\n'],
  ]);

  const { nextSteps } = await addHealthcheckToWatchStage(tree);

  const dockerfile = generatedFile(tree, path);
  assert.deepEqual(nextSteps, []);
  assert.match(dockerfile, /^RUN apk add --no-cache ffmpeg\nUSER node$/m);
  assert.match(dockerfile, /^FROM base AS runtime$/m);
});

void test.each(
  [
    {
      change: 'another image of runtime',
      from: 'FROM node:lts-alpine AS runtime\n',
      to: 'FROM node:lts-slim AS runtime\n',
    },
    {
      change: 'a comment above the first stage',
      from: 'FROM node:lts-alpine AS manifests\n',
      to: '# Mine.\nFROM node:lts-alpine AS manifests\n',
    },
    {
      change: 'other times of the check',
      from: '--interval=30s',
      to: '--interval=10s',
    },
    {
      change: 'a comment above the check',
      from: '# No `${}` so',
      to: '# Mine.\n# No `${}` so',
    },
    {
      change: 'a stage that would get the check',
      from: '\nFROM source AS build\n',
      to: '\nFROM manifests AS worker\nCMD ["node", "worker.js"]\n\nFROM source AS build\n',
    },
    {
      change: 'a stage with no name',
      from: '\nFROM source AS build\n',
      to: '\nFROM manifests\n\nFROM source AS build\n',
    },
    {
      change: 'a stage source that starts from another image',
      from: 'FROM manifests AS source\n',
      to: 'FROM node:lts-slim AS source\n',
    },
  ],
  ({ change, from, to }) =>
    test(`a Dockerfile with ${change} stays, with one next step`, async () => {
      const tree = await backendToday();
      restoreStages(tree);
      replaceIn(tree, 'Dockerfile', [[from, to]]);
      const before = fileContents(tree);

      const { nextSteps } = await addHealthcheckToWatchStage(tree);

      assert.deepEqual(nextSteps, [step]);
      assert.deepEqual(fileContents(tree), before);
    }),
);

void test.each(
  [
    {
      of: 'that builds the stage source',
      service:
        'build: { context: ., dockerfile: apps/backend/Dockerfile, target: source }',
      told: true,
    },
    {
      of: 'that extends the build of the app',
      service: 'extends: { service: backend-build }',
      told: true,
    },
    {
      of: 'that builds the image, which had the check',
      service: 'build: { context: ., dockerfile: apps/backend/Dockerfile }',
      told: false,
    },
    {
      of: 'that has the check off',
      service:
        'build: { dockerfile: apps/backend/Dockerfile, target: source }\n    healthcheck: { disable: true }',
      told: false,
    },
    {
      of: 'that builds another Dockerfile',
      service: 'build: { context: apps/worker, target: source }',
      told: false,
    },
  ],
  ({ of, service, told }) =>
    test(`with a service ${of}, the Dockerfile moves with ${told ? 'one next step' : 'no step'}`, async () => {
      const tree = await backendToday();
      replaceText(
        tree,
        'compose.yml',
        '\nvolumes:\n',
        `\n  worker:\n    ${service}\n\nvolumes:\n`,
      );
      const fresh = fileContents(tree);
      restoreStages(tree);

      const first = await addHealthcheckToWatchStage(tree);
      const migrated = fileContents(tree);
      const second = await addHealthcheckToWatchStage(tree);

      assert.deepEqual(
        first.nextSteps,
        told
          ? [
              `add-healthcheck-to-watch-stage: these services of compose.yml build a stage of ${path} that now has the health check of the app, so give each one that is no server healthcheck: { disable: true }: worker`,
            ]
          : [],
      );
      assert.deepEqual(migrated, fresh);
      assert.deepEqual(second.nextSteps, []);
      assert.deepEqual(fileContents(tree), migrated);
    }),
);

void test.each(
  [
    {
      of: 'no compose.yml',
      change: (tree: Tree) => tree.delete('compose.yml'),
    },
    {
      of: 'a compose.yml that is no YAML',
      change: (tree: Tree) => tree.write('compose.yml', 'services: ['),
    },
  ],
  ({ of, change }) =>
    test(`with ${of}, the Dockerfile moves with no step`, async () => {
      const tree = await backendToday();
      change(tree);
      const fresh = fileContents(tree);
      restoreStages(tree);

      const { nextSteps } = await addHealthcheckToWatchStage(tree);

      assert.deepEqual(nextSteps, []);
      assert.deepEqual(fileContents(tree), fresh);
    }),
);

test('a Dockerfile whose stage watch got the lines by hand stays, with no step', async () => {
  const tree = await backendToday();
  restoreStages(tree);
  replaceIn(tree, 'Dockerfile', [
    ['FROM node:lts-alpine AS runtime\n', 'FROM node:lts-slim AS runtime\n'],
    ['\nFROM source AS build\n', `${healthcheckLines}\nFROM source AS build\n`],
  ]);
  const before = fileContents(tree);

  const { nextSteps } = await addHealthcheckToWatchStage(tree);

  assert.deepEqual(nextSteps, []);
  assert.deepEqual(fileContents(tree), before);
});

test('a backend with --bundler=none stays, with no step', async () => {
  const tree = await backendToday(backendAlone, 'none');
  const before = fileContents(tree);

  const { nextSteps } = await addHealthcheckToWatchStage(tree);

  assert.deepEqual(nextSteps, []);
  assert.deepEqual(fileContents(tree), before);
});
