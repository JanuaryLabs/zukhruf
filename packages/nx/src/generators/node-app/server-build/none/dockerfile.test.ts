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
    'FROM manifests AS build',
    'FROM ${RUNTIME} AS runtime',
  ]);
});
