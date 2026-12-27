import assert from 'node:assert/strict';
import { test } from 'node:test';

import { generatedFile, generatorTree } from '../../testing/generator-tree.ts';
import nodeAppGenerator from './generator.ts';

test('src/server.ts, the watch command of compose.yml and the harness of the tests load env.ts and then instrumentation.ts before the server', async () => {
  const tree = generatorTree();

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  assert.match(
    generatedFile(tree, 'apps/backend/src/server.ts'),
    /^#!\/usr\/bin\/env -S node --import \.\/src\/env\.ts --import \.\/src\/instrumentation\.ts\n\/\/ @nx-target-name: serve\n/,
  );
  assert.match(
    generatedFile(tree, 'compose.yml'),
    /:\+node --watch --import \.\/apps\/backend\/src\/env\.ts --import \.\/apps\/backend\/src\/instrumentation\.ts apps\/backend\/src\/server\.ts\}$/m,
  );
  assert.match(
    generatedFile(tree, 'apps/backend/src/testing/server.ts'),
    /nodeOptions: \[\n\s+'--import',\n\s+'\.\/src\/env\.ts',\n\s+'--import',\n\s+'\.\/src\/instrumentation\.ts',\n\s+\],/,
  );
});

test('the image of each --bundler loads env and then instrumentation before the server', async () => {
  const tree = generatorTree();

  await nodeAppGenerator(tree, { directory: 'apps/bundle' });
  await nodeAppGenerator(tree, { directory: 'apps/source', bundler: 'none' });

  const command = (path: string) =>
    /^CMD (.+)$/m.exec(generatedFile(tree, path))?.[1];
  assert.equal(
    command('apps/bundle/Dockerfile'),
    '["node", "--enable-source-maps", "--import", "./apps/bundle/dist/env.js", "--import", "./apps/bundle/dist/instrumentation.js", "apps/bundle/dist/server.js"]',
  );
  assert.equal(
    command('apps/source/Dockerfile'),
    '["node", "--import", "./apps/source/src/env.ts", "--import", "./apps/source/src/instrumentation.ts", "apps/source/src/server.ts"]',
  );
});
