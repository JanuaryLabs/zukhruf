import assert from 'node:assert/strict';

import type { Tree } from '@nx/devkit';

import { test } from '@zukhruf/parameterized-test';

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

/** The service that node-app 0.8.841 wrote, before Compose watch. */
const composeOf841 = `services:
  # @zukhruf/nx:node-app adds this service when it is missing, and keeps the one that is here.
  backend:
    profiles:
      - backend
    image: \${BACKEND_IMAGE:-acme-backend}
    build:
      context: .
      dockerfile: apps/backend/Dockerfile
      args:
        BUILD_SHA: \${BUILD_SHA:-local}
    env_file:
      - path: \${BACKEND_ENV_FILE:-apps/backend/.env}
        required: false
    environment:
      HOST: 0.0.0.0
      PORT: 3000
    ports:
      - 127.0.0.1:\${BACKEND_PORT:-0}:3000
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

void test.each(['esbuild', 'none'] as const, (bundler) =>
  test(`a backend of --bundler=${bundler} gets what node-app 0.8.841 wrote, and a second run writes nothing`, async () => {
    const today = generatorTree();
    await nodeAppGenerator(today, { directory: 'apps/backend', bundler });
    const tree = await workspaceBefore(bundler);
    assert.equal(
      generatedFile(tree, dockerfilePath).includes(sourceBefore),
      bundler === 'none',
    );

    const first = await runBackendsInCompose(tree);
    const migrated = fileContents(tree);
    const second = await runBackendsInCompose(tree);

    assert.equal(generatedFile(tree, 'compose.yml'), composeOf841);
    assert.equal(
      generatedFile(tree, dockerfilePath),
      generatedFile(today, dockerfilePath),
    );
    assert.deepEqual(first, { nextSteps: [] });
    assert.deepEqual(second, { nextSteps: [] });
    assert.deepEqual(fileContents(tree), migrated);
  }),
);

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

const twoDocuments =
  'services:\n  web: { image: x }\n---\nservices:\n  db: { image: y }\n';
void test.each(
  [
    {
      file: 'docker-compose.yml',
      content: 'services:\n  database: { image: postgres }\n',
      step: 'Docker Compose reads one file of the root, and docker-compose.yml is there. Rename it to compose.yml, then run @zukhruf/nx:node-app again.',
    },
    {
      file: 'compose.yml',
      content: twoDocuments,
      step: 'compose.yml cannot get the service backend, because it has 2 YAML documents. Add the service by hand.',
    },
    {
      file: 'compose.yml',
      content: 'x-s: &s\n  web: { image: x }\nservices: *s\n',
      step: 'compose.yml cannot get the service backend, because its services are an alias. Add the service by hand.',
    },
  ],
  ({ file, content, step }) =>
    test(`a workspace with ${file} of ${JSON.stringify(content)} stays, with a next step`, async () => {
      const tree = await workspaceBefore('esbuild');
      tree.write(file, content);
      const before = fileContents(tree);

      const { nextSteps } = await runBackendsInCompose(tree);

      assert.deepEqual(fileContents(tree), before);
      assert.deepEqual(nextSteps, [
        `run-backends-in-compose: apps/backend gets no service. ${step}`,
      ]);
    }),
);

test('a backend whose service name another app has gets a next step', async () => {
  const tree = await workspaceBefore('esbuild');
  const compose = 'services:\n  backend:\n    build: old/backend\n';
  tree.write('compose.yml', compose);

  const { nextSteps } = await runBackendsInCompose(tree);

  assert.equal(generatedFile(tree, 'compose.yml'), compose);
  assert.deepEqual(nextSteps, [
    'run-backends-in-compose: apps/backend gets no service in compose.yml: the service backend is there and builds old/backend/Dockerfile, not apps/backend/Dockerfile. Add a service of another name by hand.',
  ]);
});

test('a backend with no Dockerfile and no PORT gets no service, and one next step', async () => {
  const tree = await workspaceBefore('esbuild');
  tree.delete(dockerfilePath);
  tree.write('apps/backend/.env.example', 'HOST=127.0.0.1\n');

  const { nextSteps } = await runBackendsInCompose(tree);

  assert.equal(tree.exists('compose.yml'), false);
  assert.deepEqual(nextSteps, [
    'run-backends-in-compose: apps/backend has no Dockerfile and no line PORT=<number> in .env.example, so it gets no service in compose.yml. Add that, then run npx nx g @zukhruf/nx:node-app apps/backend.',
  ]);
});

test('a project that node-app did not write gets no service, also with a Dockerfile and a PORT', async () => {
  const tree = await workspaceBefore('none');
  tree.delete('apps/backend/src/server.ts');
  const before = fileContents(tree);

  const { nextSteps } = await runBackendsInCompose(tree);

  assert.deepEqual(fileContents(tree), before);
  assert.deepEqual(nextSteps, []);
});
