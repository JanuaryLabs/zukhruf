import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { Tree } from '@nx/devkit';

import nodeAppGenerator from '../../generators/node-app/generator.ts';
import {
  fileContents,
  generatedFile,
  generatorTree,
} from '../../testing/generator-tree.ts';
import runBackendsInCompose from './run-backends-in-compose.ts';

const dockerfilePath = 'apps/backend/Dockerfile';

const sourceNow = `COPY --from=build --parents --exclude=**/node_modules /workspace/./**/dist ./
# Compose watch deletes a file as the user of the container, so the user owns src.
COPY --from=build --chown=1000:1000 /workspace/apps/backend/src ./apps/backend/src
`;
const sourceBefore = `COPY --from=build --parents --exclude=**/node_modules /workspace/./**/dist /workspace/./apps/backend/src ./
`;

/** The workspace of 0.8.839: no compose.yml, and src of root in the image. */
async function workspaceBefore(bundler: 'esbuild' | 'none'): Promise<Tree> {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend', bundler });
  tree.delete('compose.yml');
  tree.write(
    dockerfilePath,
    generatedFile(tree, dockerfilePath).replace(sourceNow, sourceBefore),
  );
  return tree;
}

test('a service of that name and a Dockerfile that a person wrote stay, with a next step for the Dockerfile', async () => {
  const tree = await workspaceBefore('none');
  const compose = 'services:\n  backend: { image: ours } # ours\n';
  tree.write('compose.yml', compose);
  const dockerfile = generatedFile(tree, dockerfilePath).replace(
    sourceBefore,
    'COPY --from=build /workspace ./\n',
  );
  tree.write(dockerfilePath, dockerfile);

  const { nextSteps } = await runBackendsInCompose(tree);

  assert.equal(generatedFile(tree, 'compose.yml'), compose);
  assert.equal(generatedFile(tree, dockerfilePath), dockerfile);
  assert.deepEqual(nextSteps, [
    'run-backends-in-compose: apps/backend/Dockerfile is not the Dockerfile that node-app wrote, so it stays. Compose watch cannot delete a file in the container when the image copies apps/backend/src as root: copy it with --chown=1000:1000.',
  ]);
});

test('a workspace with docker-compose.yml of "services:\\n  database: { image: postgres }\\n" stays, with a next step', async () => {
  const step =
    'Docker Compose reads one file of the root, and docker-compose.yml is there. Rename it to compose.yml, then run @zukhruf/nx:node-app again.';
  const tree = await workspaceBefore('esbuild');
  tree.write(
    'docker-compose.yml',
    'services:\n  database: { image: postgres }\n',
  );
  const before = fileContents(tree);

  const { nextSteps } = await runBackendsInCompose(tree);

  assert.deepEqual(fileContents(tree), before);
  assert.deepEqual(nextSteps, [
    `run-backends-in-compose: apps/backend gets no service. ${step}`,
  ]);
});
