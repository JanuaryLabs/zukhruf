import assert from 'node:assert/strict';
import { test } from 'node:test';

import { Linter } from 'eslint';

import { fixtureWorkspace } from '../testing/fixture-workspace.ts';
import { typescriptRuleTester } from '../testing/rule-tester.ts';
import rule from './no-short-test-timeout.ts';

const NX_PACKAGE = JSON.stringify({
  name: '@zukhruf/nx',
  exports: {
    './test.json': './test.json',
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

// The defaults of the test plugin, as packages/nx/test.json holds them.
const NX_TEST_DEFAULTS = {
  timeout: 300_000,
  testFile: String.raw`\.test\.(?:ts|mts|cts|js|mjs)$`,
  viteConfig: String.raw`^vite\.config\.(?:js|ts|mjs|mts|cjs|cts)$`,
  vitestConfig: String.raw`^vitest\.config\.(?:js|ts|mjs|mts|cjs|cts)$`,
};

// An installed @zukhruf/nx, which an nx.json entry `@zukhruf/nx/test` names.
const INSTALLED_NX = {
  'node_modules/@zukhruf/nx/package.json': NX_PACKAGE,
  'node_modules/@zukhruf/nx/test.json': JSON.stringify(NX_TEST_DEFAULTS),
};

const A_PACKAGE = JSON.stringify({ name: '@acme/a' });

test('no-short-test-timeout reports a per-test timeout below the timeout option of the @zukhruf/nx/test entry in nx.json', async () => {
  // Arrange
  await using workspace = await fixtureWorkspace({
    ...INSTALLED_NX,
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

test('an @zukhruf/nx/test entry without a timeout option gives the timeout of the test.json that the installed @zukhruf/nx exports', async () => {
  // Arrange
  await using workspace = await fixtureWorkspace({
    ...INSTALLED_NX,
    'node_modules/@zukhruf/nx/test.json': JSON.stringify({
      ...NX_TEST_DEFAULTS,
      timeout: 420_000,
    }),
    'packages/a/package.json': A_PACKAGE,
    'nx.json': JSON.stringify({ plugins: ['@zukhruf/nx/test'] }),
  });
  const filename = workspace.path('packages/a/src/a.test.ts');

  // Act + Assert
  typescriptRuleTester().run('no-short-test-timeout', rule, {
    valid: [
      { code: `test('x', { timeout: 420_000 }, async () => {});`, filename },
    ],
    invalid: [
      {
        code: `test('x', { timeout: 300_000 }, async () => {});`,
        filename,
        errors: [{ messageId: 'matched', data: { limit: '420000' } }],
      },
    ],
  });
});

test('an @zukhruf/nx that exports no test.json fails the rule with an error that names its manifest', async () => {
  // Arrange: an @zukhruf/nx older than its test.json.
  await using workspace = await fixtureWorkspace({
    'node_modules/@zukhruf/nx/package.json': JSON.stringify({
      name: '@zukhruf/nx',
      exports: { './test': './dist/test/plugin.js' },
    }),
    'packages/a/package.json': A_PACKAGE,
    'nx.json': JSON.stringify({ plugins: ['@zukhruf/nx/test'] }),
  });
  const config: Linter.Config = {
    plugins: { zukhruf: { rules: { 'no-short-test-timeout': rule } } },
    rules: { 'zukhruf/no-short-test-timeout': 'error' },
  };

  // Act + Assert
  assert.throws(
    () =>
      new Linter({ cwd: workspace.root }).verify(
        `test('x', async () => {});`,
        config,
        {
          filename: workspace.path('packages/a/src/a.test.mjs'),
        },
      ),
    /no-short-test-timeout: the @zukhruf\/nx of .*node_modules\/@zukhruf\/nx\/package\.json exports no \.\/test\.json .* install the @zukhruf\/nx of the same release as @zukhruf\/eslint\./,
  );
});

test('an nx.json that names @zukhruf/nx/test when @zukhruf/nx does not resolve fails the rule with an error that says so', async () => {
  // Arrange: @zukhruf/nx is not installed.
  await using workspace = await fixtureWorkspace({
    'packages/a/package.json': A_PACKAGE,
    'nx.json': JSON.stringify({ plugins: ['@zukhruf/nx/test'] }),
  });
  const config: Linter.Config = {
    plugins: { zukhruf: { rules: { 'no-short-test-timeout': rule } } },
    rules: { 'zukhruf/no-short-test-timeout': 'error' },
  };

  // Act + Assert
  assert.throws(
    () =>
      new Linter({ cwd: workspace.root }).verify(
        `test('x', async () => {});`,
        config,
        {
          filename: workspace.path('packages/a/src/a.test.mjs'),
        },
      ),
    /no-short-test-timeout: .*nx\.json names @zukhruf\/nx\/test, but @zukhruf\/nx cannot be resolved from /,
  );
});

test('the test files and the Vitest configs of the rule are the testFile and vitestConfig of the test.json that the installed @zukhruf/nx exports', async () => {
  // Arrange: an @zukhruf/nx whose target runs *.check.ts files and skips a
  // project with a test.config.ts.
  await using workspace = await fixtureWorkspace({
    ...INSTALLED_NX,
    'node_modules/@zukhruf/nx/test.json': JSON.stringify({
      ...NX_TEST_DEFAULTS,
      testFile: String.raw`\.check\.ts$`,
      vitestConfig: String.raw`^test\.config\.ts$`,
    }),
    'nx.json': JSON.stringify({ plugins: ['@zukhruf/nx/test'] }),
    'packages/a/package.json': A_PACKAGE,
    'packages/b/package.json': JSON.stringify({ name: '@acme/b' }),
    'packages/b/test.config.ts': 'export default {};\n',
    'packages/c/package.json': JSON.stringify({ name: '@acme/c' }),
    'packages/c/vitest.config.ts': 'export default {};\n',
  });
  const code = `test('x', { timeout: 10_000 }, async () => {});`;

  // Act + Assert
  typescriptRuleTester().run('no-short-test-timeout', rule, {
    valid: [
      { code, filename: workspace.path('packages/a/src/a.test.ts') },
      { code, filename: workspace.path('packages/b/src/a.check.ts') },
    ],
    invalid: [
      {
        code,
        filename: workspace.path('packages/a/src/a.check.ts'),
        errors: [{ messageId: 'matched', data: { limit: '300000' } }],
      },
      {
        code,
        filename: workspace.path('packages/c/src/a.check.ts'),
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
    'packages/nx/test.json': JSON.stringify(NX_TEST_DEFAULTS),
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
    ...INSTALLED_NX,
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

test('a project whose plugin names the hooks file of a plugin nested inside it does not own that mod: the hooks file belongs to the nearest plugin root', async () => {
  // Arrange: the outer plugin names the inner plugin's hooks file, which the
  // inner plugin loads too; the outer project is the nearest project above it.
  await using workspace = await fixtureWorkspace({
    ...INSTALLED_NX,
    'nx.json': JSON.stringify({ plugins: ['@zukhruf/nx/test'] }),
    'packages/outer/package.json': JSON.stringify({ name: '@acme/outer' }),
    'packages/outer/.claude-plugin/plugin.json': JSON.stringify({
      name: 'outer',
      hooks: './inner/hooks/hooks.json',
    }),
    'packages/outer/inner/.claude-plugin/plugin.json': JSON.stringify({
      name: 'inner',
    }),
    'packages/outer/inner/hooks/hooks.json': JSON.stringify({
      modules: ['./src/mod.ts'],
    }),
  });
  const code = `test('x', { timeout: 10_000 }, async () => {});`;

  // Act + Assert
  typescriptRuleTester().run('no-short-test-timeout', rule, {
    valid: [],
    invalid: [
      {
        code,
        filename: workspace.path('packages/outer/src/a.test.ts'),
        errors: [{ messageId: 'matched', data: { limit: '300000' } }],
      },
    ],
  });
});

test('a file of a project that owns a Claude Code mod gets no report, as @zukhruf/nx/test gives that project no target', async () => {
  // Arrange: a mod is a plugin's hooks file with a `modules` array, at
  // hooks/hooks.json or where the manifest's `hooks` field points, owned by
  // the nearest project above it. A plugin whose hooks file has no `modules`
  // is no mod, and a manifest that is not JSON makes none.
  await using workspace = await fixtureWorkspace({
    ...INSTALLED_NX,
    'nx.json': JSON.stringify({ plugins: ['@zukhruf/nx/test'] }),
    'packages/mod/package.json': JSON.stringify({ name: '@acme/mod' }),
    'packages/mod/.claude-plugin/plugin.json': JSON.stringify({ name: 'mod' }),
    'packages/mod/hooks/hooks.json': JSON.stringify({
      modules: ['./src/mod.ts'],
    }),
    'apps/coding/.claude-plugin/plugin.json': JSON.stringify({
      name: 'coding',
      hooks: ['./hooks/hooks.json', './mods/hooks.json'],
    }),
    'apps/coding/mods/package.json': JSON.stringify({ name: '@acme/mods' }),
    'apps/coding/mods/hooks.json': JSON.stringify({
      modules: ['./src/mod.ts'],
    }),
    'packages/hooks/package.json': JSON.stringify({ name: '@acme/hooks' }),
    'packages/hooks/.claude-plugin/plugin.json': JSON.stringify({
      name: 'hooks',
    }),
    'packages/hooks/hooks/hooks.json': JSON.stringify({ hooks: {} }),
    'packages/broken/package.json': JSON.stringify({ name: '@acme/broken' }),
    'packages/broken/.claude-plugin/plugin.json': '{',
  });
  const code = `test('x', { timeout: 10_000 }, async () => {});`;

  // Act + Assert
  typescriptRuleTester().run('no-short-test-timeout', rule, {
    valid: [
      { code, filename: workspace.path('packages/mod/src/a.test.ts') },
      { code, filename: workspace.path('apps/coding/mods/src/a.test.ts') },
    ],
    invalid: [
      {
        code,
        filename: workspace.path('packages/hooks/src/a.test.ts'),
        errors: [{ messageId: 'matched', data: { limit: '300000' } }],
      },
      {
        code,
        filename: workspace.path('packages/broken/src/a.test.ts'),
        errors: [{ messageId: 'matched', data: { limit: '300000' } }],
      },
    ],
  });
});
