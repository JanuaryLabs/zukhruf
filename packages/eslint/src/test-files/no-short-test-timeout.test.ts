import assert from 'node:assert/strict';
import { test } from 'node:test';

import { Linter } from 'eslint';

import { fixtureWorkspace } from '../testing/fixture-workspace.ts';
import { typescriptRuleTester } from '../testing/rule-tester.ts';
import rule from './no-short-test-timeout.ts';

const NX_PACKAGE = JSON.stringify({
  name: '@zukhruf/nx',
  exports: {
    './test': {
      '@zukhruf/source': './src/test/plugin.ts',
      default: './dist/test/plugin.js',
    },
    './lint': {
      '@zukhruf/source': './src/lint/plugin.ts',
      default: './dist/lint/plugin.js',
    },
  },
});

const A_PACKAGE = JSON.stringify({ name: '@acme/a' });

test('no-short-test-timeout reports a per-test timeout below the timeout option of the @zukhruf/nx/test entry in nx.json', async () => {
  // Arrange
  await using workspace = await fixtureWorkspace({
    'packages/a/package.json': A_PACKAGE,
    'nx.json': JSON.stringify({
      plugins: [
        '@nx/js/typescript',
        { plugin: '@zukhruf/nx/test', options: { timeout: 240_000 } },
      ],
    }),
  });
  const filename = workspace.path('packages/a/src/a.test.ts');

  // Act + Assert
  typescriptRuleTester().run('no-short-test-timeout', rule, {
    valid: [
      // The limit of the test target, with no option.
      { code: `test('x', async () => {});`, filename },
      { code: `test('x', { skip: true }, async () => {});`, filename },
      // At or above the limit.
      { code: `test('x', { timeout: 240_000 }, async () => {});`, filename },
      { code: `test('x', { timeout: 300_000 }, async () => {});`, filename },
      { code: `describe('x', { timeout: 600_000 }, () => {});`, filename },
      // A timeout of something other than a test.
      {
        code: `await t.waitFor(check, { interval: 5, timeout: 10_000 });`,
        filename,
      },
      { code: `spawnSync('node', [], { timeout: 1000 });`, filename },
      { code: `testing('x', { timeout: 10 }, () => {});`, filename },
      { code: `object.test('x', { timeout: 10 }, () => {});`, filename },
    ],
    invalid: [
      `test('x', { timeout: 10_000 }, async () => {});`,
      `it('x', { timeout: 2000 }, async () => {});`,
      `describe('x', { timeout: 60_000 }, () => {});`,
      `suite('x', { timeout: 60_000 }, () => {});`,
      `test.only('x', { timeout: 10 }, async () => {});`,
      `t.test('x', { timeout: 10 }, async () => {});`,
      `test.each(rows)('x', { timeout: 10 }, async () => {});`,
      `test('x', { skip, timeout: 10 }, async () => {});`,
      `test('x', { ...onUnix, timeout: 30_000 }, async () => {});`,
      // A value that the rule cannot prove.
      `test('x', { timeout: limit }, async () => {});`,
      `test('x', { timeout: timeoutForGrants(store) }, async () => {});`,
    ].map((code) => ({
      code,
      filename,
      errors: [{ messageId: 'matched', data: { limit: '240000' } }],
    })),
  });
});

test('an @zukhruf/nx/test entry without a timeout option gives the plugin default, 300000', async () => {
  // Arrange
  await using workspace = await fixtureWorkspace({
    'packages/a/package.json': A_PACKAGE,
    'nx.json': JSON.stringify({ plugins: ['@zukhruf/nx/test'] }),
  });
  const filename = workspace.path('packages/a/src/a.test.ts');

  // Act + Assert
  typescriptRuleTester().run('no-short-test-timeout', rule, {
    valid: [
      { code: `test('x', { timeout: 300_000 }, async () => {});`, filename },
    ],
    invalid: [
      {
        code: `test('x', { timeout: 240_000 }, async () => {});`,
        filename,
        errors: [{ messageId: 'matched', data: { limit: '300000' } }],
      },
    ],
  });
});

test('an nx.json entry that names the plugin by the path of the file @zukhruf/nx exports as ./test is the test plugin', async () => {
  // Arrange: zukhruf registers its own source this way.
  await using workspace = await fixtureWorkspace({
    'packages/a/package.json': A_PACKAGE,
    'nx.json': JSON.stringify({
      plugins: [
        {
          plugin: './packages/nx/src/test/plugin.ts',
          options: { timeout: 240_000 },
        },
      ],
    }),
    'packages/nx/package.json': NX_PACKAGE,
    'packages/nx/src/test/plugin.ts': 'export const createNodes = [];\n',
  });

  // Act + Assert
  typescriptRuleTester().run('no-short-test-timeout', rule, {
    valid: [],
    invalid: [
      {
        code: `test('x', { timeout: 10_000 }, async () => {});`,
        filename: workspace.path('packages/a/src/a.test.ts'),
        errors: [{ messageId: 'matched', data: { limit: '240000' } }],
      },
    ],
  });
});

test('a workspace whose nx.json has no @zukhruf/nx/test entry gets no report: its test target is its own', async () => {
  // Arrange: one path names another export of @zukhruf/nx, one a file of another package.
  await using workspace = await fixtureWorkspace({
    'packages/a/package.json': A_PACKAGE,
    'nx.json': JSON.stringify({
      plugins: [
        '@nx/vitest',
        './packages/nx/src/lint/plugin.ts',
        './tools/test/plugin.ts',
      ],
    }),
    'packages/nx/package.json': NX_PACKAGE,
    'packages/nx/src/lint/plugin.ts': 'export const createNodes = [];\n',
    'tools/package.json': JSON.stringify({
      name: '@acme/tools',
      exports: { './test': './test/plugin.ts' },
    }),
    'tools/test/plugin.ts': 'export const createNodes = [];\n',
  });

  // Act + Assert
  typescriptRuleTester().run('no-short-test-timeout', rule, {
    valid: [
      {
        code: `test('x', { timeout: 10 }, async () => {});`,
        filename: workspace.path('packages/a/src/a.test.ts'),
      },
    ],
    invalid: [],
  });
});

test('a host config that gives no-short-test-timeout a minimum is refused: the limit is a fact of nx.json', () => {
  // Arrange
  const config: Linter.Config = {
    plugins: { zukhruf: { rules: { 'no-short-test-timeout': rule } } },
    rules: { 'zukhruf/no-short-test-timeout': ['error', { minimum: 300_000 }] },
  };

  // Act + Assert
  assert.throws(
    () => new Linter().verify(`test('x', async () => {});`, config),
    /"zukhruf\/no-short-test-timeout":\s+Value \[\{"minimum":300000\}\] should NOT have more than 0 items/,
  );
});

test('a file that the @zukhruf/nx/test target does not run gets no report: a Vitest project, a .spec or .tsx test, the workspace root', async () => {
  // Arrange: the plugin skips a project with a vitest.config or a vite.config,
  // and runs only *.test.{ts,mts,cts,js,mjs} of a project below the root.
  await using workspace = await fixtureWorkspace({
    'nx.json': JSON.stringify({ plugins: ['@zukhruf/nx/test'] }),
    'package.json': JSON.stringify({
      name: 'acme',
      workspaces: ['packages/*'],
    }),
    'packages/a/package.json': A_PACKAGE,
    'packages/vitest/package.json': JSON.stringify({ name: '@acme/vitest' }),
    'packages/vitest/vitest.config.ts': 'export default {};\n',
    'packages/vite/package.json': JSON.stringify({ name: '@acme/vite' }),
    'packages/vite/vite.config.mts': 'export default { test: {} };\n',
  });
  const code = `test('x', { timeout: 10_000 }, async () => {});`;

  // Act + Assert
  typescriptRuleTester().run('no-short-test-timeout', rule, {
    valid: [
      { code, filename: workspace.path('packages/vitest/src/a.test.ts') },
      { code, filename: workspace.path('packages/vite/src/a.test.ts') },
      { code, filename: workspace.path('packages/vite/src/testing/wait.ts') },
      { code, filename: workspace.path('packages/a/src/a.spec.ts') },
      { code, filename: workspace.path('packages/a/src/a.test.tsx') },
      { code, filename: workspace.path('tools/a.test.ts') },
    ],
    invalid: [
      // The target's own test files and test helpers.
      {
        code,
        filename: workspace.path('packages/a/src/a.test.mts'),
        errors: [{ messageId: 'matched', data: { limit: '300000' } }],
      },
      {
        code,
        filename: workspace.path('packages/a/src/testing/wait.ts'),
        errors: [{ messageId: 'matched', data: { limit: '300000' } }],
      },
    ],
  });
});
