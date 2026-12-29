import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { Tree } from '@nx/devkit';

import { backendToday } from '../../testing/backend-today.ts';
import { fileContents, generatedFile } from '../../testing/generator-tree.ts';
import { replaceIn } from '../../testing/replace-in.ts';
import addHealthcheckToWatchStage from './add-healthcheck-to-watch-stage.ts';
import { baseStage, healthcheckBefore } from './written-before-base.ts';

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
    ['EXPOSE 3000\n', `EXPOSE 3000\n${healthcheckBefore}`],
  ]);
}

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

test('a Dockerfile with another image of runtime stays, with one next step', async () => {
  const tree = await backendToday();
  restoreStages(tree);
  replaceIn(tree, 'Dockerfile', [
    ['FROM node:lts-alpine AS runtime\n', 'FROM node:lts-slim AS runtime\n'],
  ]);
  const before = fileContents(tree);

  const { nextSteps } = await addHealthcheckToWatchStage(tree);

  assert.deepEqual(nextSteps, [step]);
  assert.deepEqual(fileContents(tree), before);
});
