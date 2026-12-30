import assert from 'node:assert/strict';
import { test } from 'node:test';

import { readJson, writeJson } from '@nx/devkit';

import { changes, initializedTree } from '../../testing/generator-tree.ts';
import moveParameterizedTestToTestrig from './move-parameterized-test-to-testrig.ts';

const HOOK = '.husky/pre-push.ts';

/** A repo as init wrote it before the move: its hook lists one scope. */
async function repoBeforeTheMove() {
  const tree = await initializedTree();
  const hook = tree.read(HOOK, 'utf8') ?? '';
  tree.write(HOOK, hook.replace(`['@zukhruf', '@testrig']`, `['@zukhruf']`));
  return tree;
}

test('a repo that uses the package gets the new name in each file that writes it, the new pin in the style of the old one, and the scope in its hook', async () => {
  const tree = await repoBeforeTheMove();
  writeJson(tree, 'packages/a/package.json', {
    name: '@acme/a',
    dependencies: { '@zukhruf/fs': '^0.8.880' },
    devDependencies: {
      '@zukhruf/parameterized-test': '^0.8.880',
      '@acme/b': '1.0.0',
    },
  });
  writeJson(tree, 'packages/b/package.json', {
    name: '@acme/b',
    devDependencies: { '@zukhruf/parameterized-test': '0.8.880' },
  });
  tree.write(
    'packages/a/src/a.test.ts',
    `import { type each, test } from '@zukhruf/parameterized-test';

// The program of a child process names the package in a string.
export const program = \`import { it } from "@zukhruf/parameterized-test";\`;
export const other = '@zukhruf/parameterized-test-helpers';
export type Each = typeof each;
void test.each([1], (row) => test(String(row), () => {}));
`,
  );
  tree.write(
    'packages/b/src/b.test.mjs',
    `const { test } = await import('@zukhruf/parameterized-test');\ntest('b', () => {});\n`,
  );
  tree.write(
    'docs/adr/0001-tables.md',
    'We use @zukhruf/parameterized-test.\n',
  );
  // nx migrate holds the plan of its run here, with the text of this migration.
  writeJson(tree, 'migrations.json', {
    migrations: [{ description: '@zukhruf/parameterized-test moves' }],
  });

  const { nextSteps } = await moveParameterizedTestToTestrig(tree);

  assert.equal(
    tree.read('packages/a/src/a.test.ts', 'utf8'),
    `import { type each, test } from '@testrig/parameterized';

// The program of a child process names the package in a string.
export const program = \`import { it } from "@testrig/parameterized";\`;
export const other = '@zukhruf/parameterized-test-helpers';
export type Each = typeof each;
void test.each([1], (row) => test(String(row), () => {}));
`,
  );
  assert.equal(
    tree.read('packages/b/src/b.test.mjs', 'utf8'),
    `const { test } = await import('@testrig/parameterized');\ntest('b', () => {});\n`,
  );
  assert.deepEqual(readJson(tree, 'packages/a/package.json'), {
    name: '@acme/a',
    dependencies: { '@zukhruf/fs': '^0.8.880' },
    devDependencies: { '@acme/b': '1.0.0', '@testrig/parameterized': '^0.1.1' },
  });
  assert.deepEqual(readJson(tree, 'packages/b/package.json'), {
    name: '@acme/b',
    devDependencies: { '@testrig/parameterized': '0.1.1' },
  });
  assert.match(
    tree.read(HOOK, 'utf8') ?? '',
    /new NewestRelease\(\{ scopes: \['@zukhruf', '@testrig'\] \}\)/,
  );
  assert.deepEqual(nextSteps, [
    'move-parameterized-test-to-testrig: these files still name @zukhruf/parameterized-test, which is @testrig/parameterized now; change each one that does not record the past: docs/adr/0001-tables.md',
  ]);
});

test('a second run changes nothing', async () => {
  const tree = await repoBeforeTheMove();
  tree.write(
    'src/a.test.ts',
    `import { test } from '@zukhruf/parameterized-test';\n\ntest('a', () => {});\n`,
  );
  await moveParameterizedTestToTestrig(tree);
  const after = changes(tree);

  const { nextSteps } = await moveParameterizedTestToTestrig(tree);

  assert.deepEqual(changes(tree), after);
  assert.deepEqual(nextSteps, []);
});

test('a hook whose scopes the migration cannot read stays, with the edit as a next step', async () => {
  const tree = await repoBeforeTheMove();
  const hook = `import { NewestRelease, prePush } from '@zukhruf/git-hooks';

const scopes = ['@zukhruf'] as const;
await prePush([new NewestRelease({ scopes })]);
`;
  tree.write(HOOK, hook);

  const { nextSteps } = await moveParameterizedTestToTestrig(tree);

  assert.equal(tree.read(HOOK, 'utf8'), hook);
  assert.deepEqual(nextSteps, [
    "move-parameterized-test-to-testrig: add '@testrig' to the scopes of NewestRelease in .husky/pre-push.ts by hand, or the pin of @testrig/parameterized never moves",
  ]);
});
