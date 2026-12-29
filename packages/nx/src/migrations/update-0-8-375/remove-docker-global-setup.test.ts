import assert from 'node:assert/strict';
import { test } from 'node:test';

import { writeJson } from '@nx/devkit';

import { generatorTree } from '../../testing/generator-tree.ts';
import removeDockerGlobalSetup from './remove-docker-global-setup.ts';

const reexport =
  "export {\n  globalSetup,\n  globalTeardown,\n} from '@zukhruf/testing/docker-global-setup';\n";

test('a setup file that only re-exports the setup of @zukhruf/testing is deleted, and one that does more is named in a next step and left', async () => {
  const tree = generatorTree();
  writeJson(tree, 'apps/api/project.json', { name: 'api', tags: [] });
  tree.write(
    'apps/api/src/testing/docker-global-setup.ts',
    `// The Docker run of the tests.\n${reexport}`,
  );
  writeJson(tree, 'apps/web/project.json', { name: 'web', tags: [] });
  const richer = `${reexport}export const seeded = process.env.SEED;\n`;
  tree.write('apps/web/src/testing/docker-global-setup.ts', richer);

  const { nextSteps } = await removeDockerGlobalSetup(tree);

  assert.equal(
    tree.exists('apps/api/src/testing/docker-global-setup.ts'),
    false,
  );
  assert.equal(
    tree.read('apps/web/src/testing/docker-global-setup.ts', 'utf8'),
    richer,
  );
  assert.deepEqual(nextSteps, [
    'remove-docker-global-setup: deleted apps/api/src/testing/docker-global-setup.ts, which only re-exported the Docker global setup of @zukhruf/testing (#7229).',
    'remove-docker-global-setup: apps/web/src/testing/docker-global-setup.ts does more than re-export the Docker global setup of @zukhruf/testing, so it is left; @zukhruf/nx/test no longer passes it to --test-global-setup, and @zukhruf/testing no longer exports ./docker-global-setup: move what it does into the tests and delete it (#7229).',
  ]);
});

test('a re-export-only setup file that a target names is named in a next step and left', async () => {
  const tree = generatorTree();
  writeJson(tree, 'apps/backend/project.json', {
    name: 'backend',
    targets: {
      test: {
        command:
          'node --test --test-global-setup=apps/backend/src/testing/docker-global-setup.ts "apps/backend/src/**/*.test.ts"',
      },
    },
  });
  tree.write('apps/backend/src/testing/docker-global-setup.ts', reexport);

  const { nextSteps } = await removeDockerGlobalSetup(tree);

  assert.equal(
    tree.read('apps/backend/src/testing/docker-global-setup.ts', 'utf8'),
    reexport,
  );
  assert.match(
    nextSteps[0] ?? '',
    /apps\/backend\/src\/testing\/docker-global-setup\.ts is named by a target/,
  );
});
