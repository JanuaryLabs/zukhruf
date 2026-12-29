import assert from 'node:assert/strict';
import { test } from 'node:test';

import nodeAppGenerator from '../../generators/node-app/generator.ts';
import prismaGenerator from '../../generators/prisma/generator.ts';
import sdkItGenerator from '../../generators/sdk-it/generator.ts';
import {
  changes,
  generatedFile,
  generatorTree,
} from '../../testing/generator-tree.ts';
import addToolOutputDockerignore from './add-tool-output-dockerignore.ts';

const added = '**/test-results.xml\n**/test-cpu.jsonl\n**/*.tsbuildinfo\n';

test('a repo that node-app set up before 0.8.755 gets the .dockerignore that node-app writes now', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  await sdkItGenerator(tree, { directory: 'apps/backend' });
  const today = generatedFile(tree, '.dockerignore');
  const before = today.replace(added, '');
  assert.notEqual(before, today);
  tree.write('.dockerignore', before);

  addToolOutputDockerignore(tree);

  assert.equal(generatedFile(tree, '.dockerignore'), today);
});

test('a repo with the generated .dockerignore and no sdk-it.config.ts gets the lines too', async () => {
  const tree = generatorTree();
  await prismaGenerator(tree, { directory: 'packages/db' });
  // prisma wrote the lines of the client too, up to ADR 0047.
  const today = generatedFile(tree, '.dockerignore').replace(
    '**/.env.*\n',
    '**/.env.*\n**/.sdk-it/src\n**/.sdk-it/dist\n**/.sdk-it/.project-hash\n',
  );
  const before = today.replace(added, '');
  assert.notEqual(before, today);
  tree.write('.dockerignore', before);
  assert.deepEqual(
    [...changes(tree).keys()].filter((path) =>
      path.endsWith('sdk-it.config.ts'),
    ),
    [],
  );

  addToolOutputDockerignore(tree);

  assert.equal(generatedFile(tree, '.dockerignore'), today);
});

test('a .dockerignore that the repo changed gets only the missing lines, and a second run writes nothing', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  tree.write(
    '.dockerignore',
    '# Ours\n**/.sdk-it/.project-hash\n**/.evlog\ndocs\n',
  );

  addToolOutputDockerignore(tree);
  const first = generatedFile(tree, '.dockerignore');
  addToolOutputDockerignore(tree);

  assert.equal(
    first,
    '# Ours\n**/.sdk-it/.project-hash\n**/.evlog\ndocs\n**/test-results.xml\n**/test-cpu.jsonl\n**/*.tsbuildinfo\n',
  );
  assert.equal(generatedFile(tree, '.dockerignore'), first);
});

test('a .dockerignore that no generator wrote stays, also in a repo with a node-app', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  tree.write('.dockerignore', 'node_modules\n');

  addToolOutputDockerignore(tree);

  assert.equal(generatedFile(tree, '.dockerignore'), 'node_modules\n');
});

test('a repo with a node-app and no .dockerignore gets none', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  tree.delete('.dockerignore');
  const before = changes(tree);

  addToolOutputDockerignore(tree);

  assert.deepEqual(changes(tree), before);
});
