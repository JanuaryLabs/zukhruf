import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';

import { readJsonFile, writeJson } from '@nx/devkit';

import { readKeys, readManifest } from '../../testing/generated-json.ts';
import { generatorTree } from '../../testing/generator-tree.ts';
import removeDockerGlobalSetup from './remove-docker-global-setup.ts';

const reexport =
  "export {\n  globalSetup,\n  globalTeardown,\n} from '@zukhruf/testing/docker-global-setup';\n";

test('the tag test:docker goes from each project.json and from the nx tags of each package.json, and the other tags stay', async () => {
  const tree = generatorTree();
  writeJson(tree, 'packages/a/project.json', {
    name: 'a',
    tags: ['layer:island', 'test:docker', 'std:base'],
  });
  writeJson(tree, 'packages/b/package.json', {
    name: 'b',
    nx: { tags: ['test:docker'] },
  });
  writeJson(tree, 'packages/c/project.json', { name: 'c', tags: ['scope:c'] });

  await removeDockerGlobalSetup(tree);

  assert.deepEqual(
    [
      readKeys(tree, 'packages/a/project.json').tags,
      readManifest(tree, 'packages/b/package.json').nx.tags,
      readKeys(tree, 'packages/c/project.json').tags,
    ],
    [['layer:island', 'std:base'], [], ['scope:c']],
  );
});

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

test('a re-export-only setup file that a target of its project names from the project root is named in a next step and left', async () => {
  const tree = generatorTree();
  writeJson(tree, 'apps/api/package.json', {
    name: 'api',
    nx: {
      targets: {
        e2e: {
          command:
            'node --test --test-global-setup=src/testing/docker-global-setup.ts "e2e/**/*.test.ts"',
          options: { cwd: 'apps/api' },
        },
      },
    },
  });
  tree.write('apps/api/src/testing/docker-global-setup.ts', reexport);

  const { nextSteps } = await removeDockerGlobalSetup(tree);

  assert.equal(
    tree.read('apps/api/src/testing/docker-global-setup.ts', 'utf8'),
    reexport,
  );
  assert.match(
    nextSteps[0] ?? '',
    /apps\/api\/src\/testing\/docker-global-setup\.ts is named by a target/,
  );
});

test('a second run writes nothing', async () => {
  const tree = generatorTree();
  writeJson(tree, 'packages/a/project.json', {
    name: 'a',
    tags: ['test:docker', 'std:base'],
  });
  tree.write('packages/a/src/testing/docker-global-setup.ts', reexport);
  await removeDockerGlobalSetup(tree);
  const once = tree.read('packages/a/project.json', 'utf8');
  const changed = tree.listChanges().length;

  await removeDockerGlobalSetup(tree);

  assert.equal(tree.read('packages/a/project.json', 'utf8'), once);
  assert.equal(tree.listChanges().length, changed);
  assert.deepEqual(readKeys(tree, 'packages/a/project.json').tags, [
    'std:base',
  ]);
});

test('a project.json that is not JSON is named in a next step and left, and the migration does not throw', async () => {
  const tree = generatorTree();
  const broken = '{ "name": "a", "tags": ["test:docker"\n';
  tree.write('packages/a/project.json', broken);
  writeJson(tree, 'packages/b/project.json', {
    name: 'b',
    tags: ['test:docker'],
  });

  const { nextSteps } = await removeDockerGlobalSetup(tree);

  assert.equal(tree.read('packages/a/project.json', 'utf8'), broken);
  assert.deepEqual(readKeys(tree, 'packages/b/project.json').tags, []);
  assert.match(nextSteps[0] ?? '', /packages\/a\/project\.json is not JSON/);
});

test('migrations.json names the module of the migration, so nx migrate runs it', () => {
  const { generators } = readJsonFile<{
    generators: Record<string, { implementation: string }>;
  }>(join(import.meta.dirname, '../../../migrations.json'));

  assert.equal(
    generators['remove-docker-global-setup']?.implementation,
    './dist/migrations/update-0-8-375/remove-docker-global-setup.js',
  );
});
