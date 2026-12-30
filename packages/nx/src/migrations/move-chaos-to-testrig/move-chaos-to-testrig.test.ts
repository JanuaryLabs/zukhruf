import assert from 'node:assert/strict';
import { test } from 'node:test';

import { readJson, writeJson } from '@nx/devkit';

import { generatorTree } from '../../testing/generator-tree.ts';
import moveChaosToTestrig from './move-chaos-to-testrig.ts';

test('a repo that uses the package gets the new name in its files and manifests, and a document that names it is a next step', async () => {
  const tree = generatorTree();
  writeJson(tree, 'apps/lab/package.json', {
    name: '@acme/lab',
    dependencies: { '@zukhruf/chaos': '^0.8.880', '@zukhruf/net': '^0.8.880' },
  });
  tree.write(
    'apps/lab/src/faults.ts',
    `import { Latency, Proxy } from '@zukhruf/chaos';\n\nexport const chaosMonkey = '@zukhruf/chaos-monkey';\nexport { Latency, Proxy };\n`,
  );
  tree.write('docs/lab.md', 'The lab uses @zukhruf/chaos.\n');

  const { nextSteps } = await moveChaosToTestrig(tree);

  assert.equal(
    tree.read('apps/lab/src/faults.ts', 'utf8'),
    `import { Latency, Proxy } from '@testrig/chaos';\n\nexport const chaosMonkey = '@zukhruf/chaos-monkey';\nexport { Latency, Proxy };\n`,
  );
  assert.deepEqual(readJson(tree, 'apps/lab/package.json'), {
    name: '@acme/lab',
    dependencies: { '@testrig/chaos': '^0.1.2', '@zukhruf/net': '^0.8.880' },
  });
  assert.deepEqual(nextSteps, [
    'move-chaos-to-testrig: these files still name @zukhruf/chaos, which is @testrig/chaos now; change each one that does not record the past: docs/lab.md',
  ]);
});
