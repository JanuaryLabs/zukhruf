import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import { describe, test } from '@zukhruf/parameterized-test';
import { Command } from '@zukhruf/process';

import manifest from '../../package.json' with { type: 'json' };
import { fixtureWorkspace } from '../testing/fixture-workspace.ts';
import { NX_JSON, buildProjectGraph } from '../testing/project-graph.ts';
import { fixtureConfig } from '../testing/run-eslint.ts';

const packageUrl = new URL('../../', import.meta.url);
const bin = fileURLToPath(
  new URL(manifest.bin['zukhruf-eslint-overrides'], packageUrl),
);

/**
 * A workspace named `root`, with the config `body` and `rootFiles` at its root
 * and the project `packages/app`, named `app` in its package.json, holding
 * `files`; its project graph built as `nx` builds it before a target runs.
 */
async function workspace(
  body: string,
  files: Record<string, string>,
  {
    root = 'host',
    app = '@host/app',
    rootFiles = {},
  }: { root?: string; app?: string; rootFiles?: Record<string, string> } = {},
) {
  const fixture = await fixtureWorkspace({
    'nx.json': NX_JSON,
    'package.json': JSON.stringify({
      name: root,
      private: true,
      workspaces: ['packages/*'],
    }),
    'eslint.config.mjs': fixtureConfig(body),
    ...rootFiles,
    'packages/app/package.json': JSON.stringify({ name: app }),
    'packages/app/project.json': JSON.stringify({ name: 'app' }),
    ...Object.fromEntries(
      Object.entries(files).map(([path, text]) => [
        `packages/app/${path}`,
        text,
      ]),
    ),
  });
  await buildProjectGraph(fixture.root);
  return fixture;
}

/**
 * The bin run in `folder`, by default the project's folder, with `args`.
 */
async function overrides(
  root: string,
  folder = 'packages/app',
  args: string[] = [],
) {
  const run = await new Command(process.execPath, [bin, ...args], {
    env: process.env,
    clock: globalThis,
    cwd: `${root}/${folder}`,
    name: 'zukhruf-eslint-overrides',
  }).run();
  return {
    exitCode: run.exitCode,
    lines: run.stdout.split('\n').filter((line) => line !== ''),
    stderr: run.stderr,
  };
}

// Each test starts processes of its own over a workspace of its own, so the
// tests run at the same time.
describe('zukhruf-eslint-overrides', () => {
  test('a host block that turns a preset rule off for chosen files is a finding of its block', async () => {
    // Arrange
    await using fixture = await workspace(
      `{ plugins: { zukhruf }, extends: ['zukhruf/base'] },
       {
         name: 'host/legacy',
         files: ['packages/app/src/legacy/**'],
         rules: { 'zukhruf/no-silent-catch': 'off' },
       }`,
      { 'src/legacy/a.ts': 'export {};\n', 'src/b.ts': 'export {};\n' },
    );

    // Act
    const { exitCode, lines } = await overrides(fixture.root);

    // Assert
    assert.equal(exitCode, 1);
    assert.equal(lines.length, 1);
    assert.match(
      lines[0] ?? '',
      /^eslint\.config\.mjs, block \d+ "host\/legacy": zukhruf\/no-silent-catch is off \(preset: error\) in 1 file, e\.g\. packages\/app\/src\/legacy\/a\.ts$/,
    );
  });

  // The second name starts as the names of the rules do, and the block is still
  // the host's: a preset block of the tests rules is named zukhruf/tests.
  void test.each(['host/legacy', 'tests/legacy'], (name) =>
    test(`a host block named ${name} that turns a rule of the tests namespace off is a finding of its block`, async () => {
      // Arrange
      await using fixture = await workspace(
        `{ plugins: { zukhruf }, extends: ['zukhruf/tests'] },
         {
           name: '${name}',
           files: ['packages/app/src/legacy/**'],
           rules: { 'tests/no-monkey-patch': 'off' },
         }`,
        {
          'src/legacy/a.test.js': 'export {};\n',
          'src/b.test.js': 'export {};\n',
        },
      );

      // Act
      const { exitCode, lines } = await overrides(fixture.root);

      // Assert
      assert.equal(exitCode, 1);
      assert.deepEqual(
        lines.map((line) => line.replace(/block \d+/, 'block N')),
        [
          `eslint.config.mjs, block N "${name}": tests/no-monkey-patch is off (preset: error) in 1 file, e.g. packages/app/src/legacy/a.test.js`,
        ],
      );
    }),
  );

  test('a host block that turns the rule of eslint-node-test off is a finding, and the raise of a warning to an error is none', async () => {
    // Arrange
    await using fixture = await workspace(
      `{ plugins: { zukhruf }, extends: ['zukhruf/base', 'zukhruf/tests'] },
       {
         name: 'host/raised',
         files: ['**/*.test.js'],
         rules: { 'zukhruf/no-of-suffix': 'error' },
       },
       {
         name: 'host/legacy',
         files: ['packages/app/src/legacy/**'],
         rules: { 'node-test/require-throws-expectation': 'off' },
       }`,
      {
        'src/legacy/a.test.js': 'export {};\n',
        'src/b.test.js': 'export {};\n',
      },
    );

    // Act
    const { exitCode, lines } = await overrides(fixture.root);

    // Assert
    assert.equal(exitCode, 1);
    assert.deepEqual(
      lines.map((line) => line.replace(/block \d+/, 'block N')),
      [
        'eslint.config.mjs, block N "host/legacy": node-test/require-throws-expectation is off (preset: error) in 1 file, e.g. packages/app/src/legacy/a.test.js',
      ],
    );
  });

  test('a block named generated/… that turns a preset rule off is printed as generated code and is not a finding', async () => {
    // Arrange
    await using fixture = await workspace(
      `{ plugins: { zukhruf }, extends: ['zukhruf/base'] },
       {
         name: 'generated/x',
         files: ['packages/app/src/kit/**'],
         rules: { 'zukhruf/no-silent-catch': 'off' },
       }`,
      { 'src/kit/a.ts': 'export {};\n', 'src/b.ts': 'export {};\n' },
    );

    // Act
    const { exitCode, lines } = await overrides(fixture.root);

    // Assert
    assert.equal(exitCode, 0);
    assert.equal(lines.length, 1);
    assert.match(
      lines[0] ?? '',
      /^generated: eslint\.config\.mjs, block \d+ "generated\/x": zukhruf\/no-silent-catch is off \(preset: error\) in 1 file, e\.g\. packages\/app\/src\/kit\/a\.ts$/,
    );
  });

  test('an unnamed block that turns a preset rule off for generated code is a finding', async () => {
    // Arrange
    await using fixture = await workspace(
      `{ plugins: { zukhruf }, extends: ['zukhruf/base'] },
       {
         files: ['packages/app/src/kit/**'],
         rules: { 'zukhruf/no-silent-catch': 'off' },
       }`,
      { 'src/kit/a.ts': 'export {};\n', 'src/b.ts': 'export {};\n' },
    );

    // Act
    const { exitCode, lines } = await overrides(fixture.root);

    // Assert
    assert.equal(exitCode, 1);
    assert.equal(lines.length, 1);
    assert.match(
      lines[0] ?? '',
      /^eslint\.config\.mjs, block \d+ \(files: packages\/app\/src\/kit\/\*\*\): zukhruf\/no-silent-catch is off \(preset: error\) in 1 file, e\.g\. packages\/app\/src\/kit\/a\.ts$/,
    );
  });

  test('a host block that lowers a preset rule from error to warn is a finding', async () => {
    // Arrange
    await using fixture = await workspace(
      `{ plugins: { zukhruf }, extends: ['zukhruf/base'] },
       { name: 'host/warn', rules: { 'zukhruf/no-node-env': 'warn' } }`,
      { 'src/a.ts': 'export {};\n', 'src/b.ts': 'export {};\n' },
    );

    // Act
    const { exitCode, lines } = await overrides(fixture.root);

    // Assert
    assert.equal(exitCode, 1);
    assert.equal(lines.length, 1);
    assert.match(
      lines[0] ?? '',
      /^eslint\.config\.mjs, block \d+ "host\/warn": zukhruf\/no-node-env is warn \(preset: error\) in 2 files, e\.g\. packages\/app\/src\/a\.ts$/,
    );
  });

  test('a host block that gives a preset rule other options at the same severity is a finding', async () => {
    // Arrange
    await using fixture = await workspace(
      `{ plugins: { zukhruf }, extends: ['zukhruf/base'] },
       {
         name: 'host/options',
         rules: { 'prefer-const': ['error', { destructuring: 'all' }] },
       }`,
      { 'src/a.ts': 'export {};\n' },
    );

    // Act
    const { exitCode, lines } = await overrides(fixture.root);

    // Assert
    assert.equal(exitCode, 1);
    assert.equal(lines.length, 1);
    assert.match(
      lines[0] ?? '',
      /^eslint\.config\.mjs, block \d+ "host\/options": prefer-const has the options \[\{"destructuring":"all","ignoreReadBeforeAssign":false\}\] \(preset: \[\{"destructuring":"any","ignoreReadBeforeAssign":false\}\]\) in 1 file, e\.g\. packages\/app\/src\/a\.ts$/,
    );
  });

  test('a host block that turns inline config back on is a finding', async () => {
    // Arrange
    await using fixture = await workspace(
      `{ plugins: { zukhruf }, extends: ['zukhruf/base'] },
       { name: 'host/directives', linterOptions: { noInlineConfig: false } }`,
      { 'src/a.ts': 'export {};\n' },
    );

    // Act
    const { exitCode, lines } = await overrides(fixture.root);

    // Assert
    assert.equal(exitCode, 1);
    assert.equal(lines.length, 1);
    assert.match(
      lines[0] ?? '',
      /^eslint\.config\.mjs, block \d+ "host\/directives": linterOptions\.noInlineConfig is false \(preset: true\) in 1 file, e\.g\. packages\/app\/src\/a\.ts$/,
    );
  });

  void test.each(
    [
      {
        preset: 'zukhruf/base',
        scope: "files: ['packages/app/src/only/**']",
        glob: 'packages/app/src/only/**',
        files: { 'src/only/a.ts': 'export {};\n', 'src/b.ts': 'export {};\n' },
      },
      {
        preset: 'zukhruf/base',
        scope: "files: ['**/src/only/**']",
        glob: '**/src/only/**',
        files: { 'src/only/a.ts': 'export {};\n', 'src/b.ts': 'export {};\n' },
      },
      {
        preset: 'zukhruf/base',
        scope: "ignores: ['**/legacy/**']",
        glob: '**/legacy/**',
        files: {
          'src/legacy/a.ts': 'export {};\n',
          'src/b.ts': 'export {};\n',
        },
      },
      {
        preset: 'island/recommended',
        scope: "files: ['packages/app/src/only/**']",
        glob: 'packages/app/src/only/**',
        files: { 'src/only/a.ts': 'export {};\n', 'src/b.ts': 'export {};\n' },
      },
      {
        preset: 'island/recommended',
        scope: "ignores: ['**/legacy/**']",
        glob: '**/legacy/**',
        files: {
          'src/legacy/a.ts': 'export {};\n',
          'src/b.ts': 'export {};\n',
        },
      },
      {
        preset: 'manifest/recommended',
        scope: "files: ['packages/app/*']",
        glob: 'packages/app/*',
        files: { 'src/a.ts': 'export {};\n' },
      },
      {
        preset: 'manifest/recommended',
        scope: "ignores: ['**/legacy/**']",
        glob: '**/legacy/**',
        files: { 'src/a.ts': 'export {};\n' },
      },
    ],
    ({ preset, scope, glob, files }) =>
      test(`a host that scopes ${preset}, a preset of every file, with ${scope} is a finding`, async () => {
        // Arrange
        const namespace = preset.slice(0, preset.indexOf('/'));
        await using fixture = await workspace(
          `{ ${scope}, plugins: { ${namespace} }, extends: ['${preset}'] }`,
          files,
        );

        // Act
        const { exitCode, lines } = await overrides(fixture.root);

        // Assert
        assert.equal(exitCode, 1);
        assert.deepEqual(
          lines.map((line) => line.replaceAll(/\d+/g, 'N')),
          [
            `eslint.config.mjs: ${preset}, a preset of every file, is scoped to ${glob} in N blocks, e.g. block N "UserConfig[N] > ${preset}[N]"`,
          ],
        );
      }),
  );

  test('a host that scopes a preset of every file to a glob that matches no file is a finding', async () => {
    // Arrange
    await using fixture = await workspace(
      `{
         files: ['packages/app/src/legacy/**'],
         plugins: { zukhruf },
         extends: ['zukhruf/base'],
       }`,
      { 'src/a.ts': 'export {};\n' },
    );

    // Act
    const { exitCode, lines } = await overrides(fixture.root);

    // Assert
    assert.equal(exitCode, 1);
    assert.deepEqual(
      lines.map((line) => line.replaceAll(/\d+/g, 'N')),
      [
        'eslint.config.mjs: zukhruf/base, a preset of every file, is scoped to packages/app/src/legacy/** in N blocks, e.g. block N "UserConfig[N] > zukhruf/base[N]"',
      ],
    );
  });

  test('a host with no ESLint config file fails with exit 2', async () => {
    // Arrange
    await using fixture = await workspace(
      `{ plugins: { zukhruf }, extends: ['zukhruf/base'] }`,
      { 'src/a.ts': 'export {};\n' },
    );
    await rm(fixture.path('eslint.config.mjs'));

    // Act
    const { exitCode, lines, stderr } = await overrides(fixture.root);

    // Assert
    assert.deepEqual(
      { exitCode, lines, first: stderr.split('\n')[0] },
      {
        exitCode: 2,
        lines: [],
        first: 'Could not find config file.',
      },
    );
  });

  test('a host that scopes hermes/recommended, a preset of a place, to some of its files has no finding', async () => {
    // Arrange
    await using fixture = await workspace(
      `{
         files: ['packages/app/src/mobile/**'],
         plugins: { hermes },
         extends: ['hermes/recommended'],
       }`,
      { 'src/mobile/a.ts': 'export {};\n', 'src/b.ts': 'export {};\n' },
    );

    // Act
    const { exitCode, lines } = await overrides(fixture.root);

    // Assert
    assert.deepEqual({ exitCode, lines }, { exitCode: 0, lines: [] });
  });

  test('a package outside zukhruf that takes the name of a package of zukhruf is a finding', async () => {
    // Arrange
    await using fixture = await workspace(
      `{ plugins: { zukhruf }, extends: ['zukhruf/base'] }`,
      { 'src/a.ts': 'export {};\n' },
      { app: '@zukhruf/sql' },
    );

    // Act
    const { exitCode, lines } = await overrides(fixture.root);

    // Assert
    assert.equal(exitCode, 1);
    assert.deepEqual(lines, [
      'packages/app/package.json: takes the name @zukhruf/sql of an owner of a rule of zukhruf, so each rule that @zukhruf/sql owns is silent in its files',
    ]);
  });

  test('a package outside zukhruf named under the scope of zukhruf that owns no rule is not a finding', async () => {
    // Arrange
    await using fixture = await workspace(
      `{ plugins: { zukhruf }, extends: ['zukhruf/base'] }`,
      { 'src/a.ts': 'export {};\n' },
      { app: '@zukhruf/mteb' },
    );

    // Act
    const { exitCode, lines } = await overrides(fixture.root);

    // Assert
    assert.deepEqual({ exitCode, lines }, { exitCode: 0, lines: [] });
  });

  test('a folder with no Nx project at or under it fails with exit 2', async () => {
    // Arrange
    await using fixture = await workspace(
      `{ plugins: { zukhruf }, extends: ['zukhruf/base'] }`,
      { 'src/a.ts': 'export {};\n' },
    );

    // Act
    const { exitCode, lines, stderr } = await overrides(
      fixture.root,
      'packages/app/src',
    );

    // Assert
    assert.deepEqual(
      { exitCode, lines, first: stderr.split('\n')[0] },
      {
        exitCode: 2,
        lines: [],
        first: 'No Nx project is at or under packages/app/src.',
      },
    );
  });

  test('with --project, a root project checks only its own files and not those of a project under it', async () => {
    // Arrange
    await using fixture = await workspace(
      `{ plugins: { zukhruf }, extends: ['zukhruf/base'] },
       {
         name: 'host/legacy',
         files: ['packages/app/src/legacy/**'],
         rules: { 'zukhruf/no-silent-catch': 'off' },
       }`,
      { 'src/legacy/a.ts': 'export {};\n' },
      {
        rootFiles: {
          'project.json': JSON.stringify({ name: 'host' }),
          'src/r.ts': 'export {};\n',
        },
      },
    );

    // Act
    const [root, nested] = await Promise.all([
      overrides(fixture.root, '.', ['--project', 'host']),
      overrides(fixture.root, 'packages/app', ['--project', 'app']),
    ]);

    // Assert
    assert.deepEqual(
      { exitCode: root.exitCode, lines: root.lines },
      { exitCode: 0, lines: [] },
    );
    assert.equal(nested.exitCode, 1);
    assert.equal(nested.lines.length, 1);
    assert.match(
      nested.lines[0] ?? '',
      /^eslint\.config\.mjs, block \d+ "host\/legacy": zukhruf\/no-silent-catch is off \(preset: error\) in 1 file, e\.g\. packages\/app\/src\/legacy\/a\.ts$/,
    );
  });

  test('in zukhruf itself, its own packages are not findings', async () => {
    // Arrange
    await using fixture = await workspace(
      `{ plugins: { zukhruf }, extends: ['zukhruf/base'] }`,
      { 'src/a.ts': 'export {};\n' },
      { root: 'zukhruf', app: '@zukhruf/sql' },
    );

    // Act
    const { exitCode, lines } = await overrides(fixture.root);

    // Assert
    assert.deepEqual({ exitCode, lines }, { exitCode: 0, lines: [] });
  });

  test('a host that raises a preset rule and scopes a preset of a place has no finding', async () => {
    // Arrange
    await using fixture = await workspace(
      `{ plugins: { zukhruf }, extends: ['zukhruf/base'] },
       {
         files: ['packages/app/src/server/**'],
         plugins: { zukhruf },
         extends: ['zukhruf/env'],
       },
       { rules: { 'zukhruf/no-of-suffix': 'error' } }`,
      { 'src/server/a.ts': 'export {};\n', 'src/b.ts': 'export {};\n' },
    );

    // Act
    const { exitCode, lines } = await overrides(fixture.root);

    // Assert
    assert.deepEqual({ exitCode, lines }, { exitCode: 0, lines: [] });
  });
});
