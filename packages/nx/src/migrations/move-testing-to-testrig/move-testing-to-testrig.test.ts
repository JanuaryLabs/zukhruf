import assert from 'node:assert/strict';
import { test } from 'node:test';

import { readJson, writeJson } from '@nx/devkit';

import { changes, generatorTree } from '../../testing/generator-tree.ts';
import moveTestingToTestrig from './move-testing-to-testrig.ts';

test('each project gets the packages that its files import, and one that imports none loses the old one', async () => {
  const tree = generatorTree();
  writeJson(tree, 'packages/a/package.json', {
    name: '@acme/a',
    devDependencies: { '@zukhruf/testing': '^0.8.880', pg: '8.23.1' },
  });
  writeJson(tree, 'packages/b/package.json', {
    name: '@acme/b',
    devDependencies: { '@zukhruf/testing': '0.8.880' },
  });
  writeJson(tree, 'packages/unused/package.json', {
    name: '@acme/unused',
    devDependencies: { '@zukhruf/testing': '0.8.880', pg: '8.23.1' },
  });
  tree.write(
    'packages/a/src/a.test.ts',
    `import { waitFor } from '@zukhruf/testing/async';
import { Postgres } from '@zukhruf/testing/postgres';

export const child = \`import { Postgres } from '@zukhruf/testing/postgres';\`;
export const other = '@zukhruf/testing-library/async';
export { Postgres, waitFor };
`,
  );
  tree.write(
    'packages/b/src/b.test.ts',
    `import { Mariadb } from '@zukhruf/testing/mariadb';\nimport { Mysql } from '@zukhruf/testing/mysql';\nimport { notInstalled } from '@zukhruf/testing/preload';\n\nexport { Mariadb, Mysql, notInstalled };\n`,
  );

  const { nextSteps } = await moveTestingToTestrig(tree);

  assert.equal(
    tree.read('packages/a/src/a.test.ts', 'utf8'),
    `import { waitFor } from '@testrig/eventually';
import { Postgres } from '@testrig/postgres';

export const child = \`import { Postgres } from '@testrig/postgres';\`;
export const other = '@zukhruf/testing-library/async';
export { Postgres, waitFor };
`,
  );
  assert.equal(
    tree.read('packages/b/src/b.test.ts', 'utf8'),
    `import { Mariadb } from '@testrig/mysql/mariadb';\nimport { Mysql } from '@testrig/mysql';\nimport { notInstalled } from '@testrig/not-installed';\n\nexport { Mariadb, Mysql, notInstalled };\n`,
  );
  assert.deepEqual(
    ['a', 'b', 'unused'].map((each) =>
      readJson<object>(tree, `packages/${each}/package.json`),
    ),
    [
      {
        name: '@acme/a',
        devDependencies: {
          '@testrig/eventually': '^0.1.4',
          '@testrig/postgres': '^0.1.4',
          pg: '8.23.1',
        },
      },
      {
        name: '@acme/b',
        devDependencies: {
          '@testrig/mysql': '0.1.4',
          '@testrig/not-installed': '0.1.4',
        },
      },
      { name: '@acme/unused', devDependencies: { pg: '8.23.1' } },
    ],
  );
  assert.deepEqual(nextSteps, []);
});

test('a file that uses retryUntilReady and a document that names the old package are next steps, and a second run changes nothing', async () => {
  const tree = generatorTree();
  writeJson(tree, 'package.json', {
    name: '@acme/source',
    devDependencies: { '@zukhruf/testing': '0.8.880' },
  });
  tree.write(
    'src/server.test.ts',
    `import { retryUntilReady } from '@zukhruf/testing/async';\n\nawait retryUntilReady(() => fetch('http://localhost'));\n`,
  );
  tree.write('docs/tests.md', 'Waits come from @zukhruf/testing/async.\n');

  const { nextSteps } = await moveTestingToTestrig(tree);

  assert.deepEqual(nextSteps, [
    'move-testing-to-testrig: retryUntilReady is gone; in these files, use waitFor(check, { signal: t.signal }) of @testrig/eventually, or poll of @zukhruf/async outside a test: src/server.test.ts',
    'move-testing-to-testrig: these files still name @zukhruf/testing, which is one @testrig package for each entry now; change each one that does not record the past: docs/tests.md',
  ]);
  const after = changes(tree);
  await moveTestingToTestrig(tree);
  assert.deepEqual(changes(tree), after);
});

test('a compose file that builds images from the package builds them from their new folders, and its project gets the packages', async () => {
  const tree = generatorTree();
  writeJson(tree, 'package.json', {
    name: '@acme/source',
    devDependencies: { '@zukhruf/testing': '0.8.880' },
  });
  tree.write(
    'compose.yml',
    'services:\n  issuer:\n    build: ./node_modules/@zukhruf/testing/dist/oidc/issuer.image\n  database:\n    build: ./node_modules/@zukhruf/testing/dist/databases/sqlserver-full-text-search.image\n',
  );

  const { nextSteps } = await moveTestingToTestrig(tree);

  assert.equal(
    tree.read('compose.yml', 'utf8'),
    'services:\n  issuer:\n    build: ./node_modules/@testrig/oidc/dist/issuer.image\n  database:\n    build: ./node_modules/@testrig/sqlserver/dist/sqlserver-full-text-search.image\n',
  );
  assert.deepEqual(readJson(tree, 'package.json'), {
    name: '@acme/source',
    devDependencies: {
      '@testrig/oidc': '0.1.4',
      '@testrig/sqlserver': '0.1.4',
    },
  });
  assert.deepEqual(nextSteps, []);
});

test('a repo with the prisma area keeps a Postgres in its root manifest, where migrate:check of @zukhruf/nx loads it', async () => {
  const tree = generatorTree();
  writeJson(tree, 'nx.json', { plugins: ['@zukhruf/nx/prisma'] });
  writeJson(tree, 'package.json', {
    name: '@acme/source',
    devDependencies: { '@zukhruf/testing': '0.8.880' },
  });

  await moveTestingToTestrig(tree);

  assert.deepEqual(readJson(tree, 'package.json'), {
    name: '@acme/source',
    devDependencies: { '@testrig/postgres': '0.1.4' },
  });
});
