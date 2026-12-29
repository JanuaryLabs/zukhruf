import assert from 'node:assert/strict';
import { test } from 'node:test';

import nodeAppGenerator from '../../generators/node-app/generator.ts';
import { generatedFile, generatorTree } from '../../testing/generator-tree.ts';
import addToolOutputDockerignore from './add-tool-output-dockerignore.ts';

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
