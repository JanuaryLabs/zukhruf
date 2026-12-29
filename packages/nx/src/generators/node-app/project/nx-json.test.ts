import assert from 'node:assert/strict';

import { writeJson } from '@nx/devkit';

import { test } from '@zukhruf/parameterized-test';

import { readNxJson } from '../../../testing/generated-json.ts';
import { generatorTree } from '../../../testing/generator-tree.ts';
import nodeAppGenerator from '../generator.ts';

test('a generator default that is there keeps its value and its place', async () => {
  const tree = generatorTree();
  writeJson(tree, 'nx.json', {
    generators: {
      '@nx/node': { application: { docker: true, linter: 'none' } },
    },
  });

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  const options = Object.entries(
    readNxJson(tree).generators['@nx/node'].application,
  );
  assert.deepEqual(options.slice(0, 2), [
    ['docker', true],
    ['linter', 'none'],
  ]);
});
