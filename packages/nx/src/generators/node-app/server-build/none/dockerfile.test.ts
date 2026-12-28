import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  generatedFile,
  generatorTree,
} from '../../../../testing/generator-tree.ts';
import nodeAppGenerator from '../../generator.ts';

test('RUNTIME names the image of the last stage only, and the installs and the build stay on Node', async () => {
  const tree = generatorTree();

  await nodeAppGenerator(tree, { directory: 'apps/backend', bundler: 'none' });

  const dockerfile = generatedFile(tree, 'apps/backend/Dockerfile');
  assert.deepEqual(dockerfile.match(/^(?:ARG RUNTIME|FROM).*$/gm), [
    'ARG RUNTIME=node:lts-alpine',
    'FROM node:lts-alpine AS manifests',
    'FROM manifests AS dependencies',
    'FROM manifests AS source',
    'FROM source AS build',
    'FROM ${RUNTIME} AS runtime',
  ]);
});

test('the last stage, which a laptop runs too, has the health check', async () => {
  const tree = generatorTree();

  await nodeAppGenerator(tree, { directory: 'apps/backend', bundler: 'none' });

  const dockerfile = generatedFile(tree, 'apps/backend/Dockerfile');
  assert.match(dockerfile, / AS runtime\n(?:(?!FROM ).*\n)*HEALTHCHECK /);
  assert.equal(dockerfile.split('HEALTHCHECK ').length, 2);
  assert.match(dockerfile, /HEALTHCHECK .*\n.* \+ '\/api\/healthz'\)/);
});

test('the image gives src to the user that runs it, and nothing else', async () => {
  const tree = generatorTree();

  await nodeAppGenerator(tree, { directory: 'apps/backend', bundler: 'none' });

  const dockerfile = generatedFile(tree, 'apps/backend/Dockerfile');
  assert.deepEqual(dockerfile.match(/^.*--chown.*$|^USER .*$/gm), [
    'COPY --from=build --chown=1000:1000 /workspace/apps/backend/src ./apps/backend/src',
    'USER 1000',
  ]);
});
