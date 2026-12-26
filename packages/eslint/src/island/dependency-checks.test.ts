import assert from 'node:assert/strict';

import { describe, test } from '@zukhruf/parameterized-test';

import { fixtureWorkspace } from '../testing/fixture-workspace.ts';
import { NX_JSON, buildProjectGraph } from '../testing/project-graph.ts';
import { fixtureConfig, lint } from '../testing/run-eslint.ts';

const LEFT_PAD =
  'sha512-XI5MPzVNApjAyhQzphX8BkmKsKUxD4LdyK24iZeQ9x9KXt8ys0eo2V1lPb4fGkuVqsXHKVjTomyT2l2mnaTfZQA==';

/** A module that imports the npm package left-pad. */
const PAD = `import leftPad from 'left-pad';\nexport const padded = leftPad('hi', 5);\n`;

/**
 * A workspace whose one project is the island `@fx/greet` at `libs/greet`: it
 * ships `src/index.ts`, which imports nothing, and lists left-pad only in
 * `devDependencies`. `manifest` replaces fields of its package.json, and
 * `files` adds files under its folder.
 */
function islandWorkspace(
  manifest: Record<string, unknown>,
  files: Record<string, string>,
): Record<string, string> {
  return {
    'nx.json': NX_JSON,
    'package.json': JSON.stringify({
      name: 'fx',
      private: true,
      workspaces: ['libs/*'],
      dependencies: { 'left-pad': '1.3.0' },
    }),
    'package-lock.json': JSON.stringify({
      name: 'fx',
      lockfileVersion: 3,
      requires: true,
      packages: {
        '': {
          name: 'fx',
          workspaces: ['libs/*'],
          dependencies: { 'left-pad': '1.3.0' },
        },
        'libs/greet': { name: '@fx/greet', version: '0.0.0' },
        'node_modules/@fx/greet': { resolved: 'libs/greet', link: true },
        'node_modules/left-pad': {
          version: '1.3.0',
          resolved: 'https://registry.npmjs.org/left-pad/-/left-pad-1.3.0.tgz',
          integrity: LEFT_PAD,
        },
      },
    }),
    'node_modules/left-pad/package.json': JSON.stringify({
      name: 'left-pad',
      version: '1.3.0',
    }),
    'eslint.config.mjs': fixtureConfig(
      `{ plugins: { island }, extends: ['island/recommended'] }`,
    ),
    'libs/greet/package.json': JSON.stringify({
      name: '@fx/greet',
      version: '0.0.0',
      exports: { '.': './src/index.ts' },
      devDependencies: { 'left-pad': '1.3.0' },
      ...manifest,
    }),
    'libs/greet/project.json': JSON.stringify({
      name: 'greet',
      projectType: 'library',
      tags: ['layer:island'],
      targets: {
        build: { executor: 'nx:run-commands', options: { command: 'true' } },
      },
    }),
    'libs/greet/src/index.ts': `export const greet = () => 'hi';\n`,
    ...Object.fromEntries(
      Object.entries(files).map(([name, source]) => [
        `libs/greet/${name}`,
        source,
      ]),
    ),
  };
}

// Each test lints a workspace of its own, in ESLint processes of its own,
// so the tests run at the same time.
describe('island/dependency-checks counts test support as manifest/dependency-checks does', () => {
  void test.each(
    [
      [
        'a testing folder that npm does not publish',
        { files: ['src/index.ts'] },
        { 'src/testing/pad.ts': PAD },
      ],
      [
        'a testing folder of which npm publishes only a data file',
        { files: ['src/index.ts', 'src/**/*.json'] },
        { 'src/testing/pad.ts': PAD, 'src/testing/data.json': '{}\n' },
      ],
      [
        'a testing folder that a private package exports as ./testing from its build',
        {
          private: true,
          exports: {
            '.': { types: './dist/index.d.ts', default: './dist/index.js' },
            './testing': {
              types: './dist/testing/pad.d.ts',
              default: './dist/testing/pad.js',
            },
          },
        },
        { 'src/testing/pad.ts': PAD },
      ],
      [
        'the file that a private package exports as ./testing',
        {
          private: true,
          exports: { '.': './src/index.ts', './testing': './src/testing.ts' },
        },
        { 'src/testing.ts': PAD },
      ],
      [
        'the build context of an image, whose own manifest declares them',
        {},
        { 'src/greeter.image/host.mjs': PAD },
      ],
    ] as const,
    ([support, manifest, files]) =>
      test(`the imports of ${support} are not dependencies of an island`, async () => {
        // Arrange
        await using workspace = await fixtureWorkspace(
          islandWorkspace(manifest, files),
        );
        await buildProjectGraph(workspace.root);

        // Act
        const findings = await lint(workspace.root, [
          'libs/greet/package.json',
        ]);

        // Assert
        assert.deepEqual(findings, []);
      }),
  );

  void test.each(
    [
      ['a source file outside test support', {}, { 'src/pad.ts': PAD }],
      [
        'a testing folder that npm publishes, because no files field leaves it out,',
        {},
        { 'src/testing/pad.ts': PAD },
      ],
      [
        'a testing folder that a public package exports as ./testing',
        {
          exports: {
            '.': './dist/index.js',
            './testing': './dist/testing/pad.js',
          },
          files: ['dist'],
        },
        { 'src/testing/pad.ts': PAD },
      ],
      [
        'a testing folder whose build a files glob with braces names',
        { exports: undefined, files: ['dist/testing/*.{js,mjs}'] },
        { 'src/testing/pad.ts': PAD },
      ],
    ] as const,
    ([shipped, manifest, files]) =>
      test(`an island declares in its dependencies what ${shipped} imports`, async () => {
        // Arrange
        await using workspace = await fixtureWorkspace(
          islandWorkspace(manifest, files),
        );
        await buildProjectGraph(workspace.root);

        // Act
        const findings = await lint(workspace.root, [
          'libs/greet/package.json',
        ]);

        // Assert
        assert.deepEqual(
          findings.map(({ ruleId }) => ruleId),
          ['island/dependency-checks'],
        );
        assert.match(findings[0]?.message ?? '', /left-pad/);
      }),
  );

  test('an island declares what a testing folder imports that the build target of the rule options builds into a published folder', async () => {
    // Arrange: the compile target names a tsconfig that is not at the island's root.
    await using workspace = await fixtureWorkspace({
      ...islandWorkspace(
        { exports: undefined, files: ['dist'] },
        {
          'src/testing/pad.ts': PAD,
          'project.json': JSON.stringify({
            name: 'greet',
            projectType: 'library',
            tags: ['layer:island'],
            targets: {
              compile: {
                executor: 'nx:run-commands',
                options: {
                  command: 'true',
                  tsConfig: '{projectRoot}/config/tsconfig.build.json',
                },
              },
            },
          }),
          'config/tsconfig.build.json': JSON.stringify({
            compilerOptions: { rootDir: '../src', outDir: '../dist' },
            include: ['../src'],
          }),
        },
      ),
      'eslint.config.mjs': fixtureConfig(`[
        { plugins: { island }, extends: ['island/recommended'] },
        {
          files: ['**/package.json'],
          rules: {
            'island/dependency-checks': ['error', { buildTargets: ['compile'] }],
          },
        },
      ]`),
    });
    await buildProjectGraph(workspace.root);

    // Act
    const findings = await lint(workspace.root, ['libs/greet/package.json']);

    // Assert
    assert.deepEqual(
      findings.map(({ ruleId }) => ruleId),
      ['island/dependency-checks'],
    );
    assert.match(findings[0]?.message ?? '', /left-pad/);
  });

  test('an island without a build target declares what its source imports', async () => {
    // Arrange
    await using workspace = await fixtureWorkspace(
      islandWorkspace(
        {},
        {
          'src/pad.ts': PAD,
          'project.json': JSON.stringify({
            name: 'greet',
            projectType: 'library',
            tags: ['layer:island'],
          }),
        },
      ),
    );
    await buildProjectGraph(workspace.root);

    // Act
    const findings = await lint(workspace.root, ['libs/greet/package.json']);

    // Assert
    assert.deepEqual(
      findings.map(({ ruleId }) => ruleId),
      ['island/dependency-checks'],
    );
    assert.match(findings[0]?.message ?? '', /left-pad/);
  });

  test('an island declares what only a generated, gitignored module that it ships imports', async () => {
    // Arrange
    await using workspace = await fixtureWorkspace({
      ...islandWorkspace(
        {},
        {
          'src/index.ts': `export { padded } from './generated/client.ts';\n`,
          'src/generated/client.ts': PAD,
        },
      ),
      '.gitignore': 'libs/greet/src/generated\n',
    });
    await buildProjectGraph(workspace.root);

    // Act
    const findings = await lint(workspace.root, ['libs/greet/package.json']);

    // Assert
    assert.deepEqual(
      findings.map(({ ruleId }) => ruleId),
      ['island/dependency-checks'],
    );
    assert.match(findings[0]?.message ?? '', /left-pad/);
  });

  test('a package that the rule options ignore gets no check of its range', async () => {
    // Arrange: the root installs left-pad 1.3.0.
    await using workspace = await fixtureWorkspace({
      ...islandWorkspace({ dependencies: { 'left-pad': '^1.4.0' } }, {}),
      'eslint.config.mjs': fixtureConfig(`[
        { plugins: { island }, extends: ['island/recommended'] },
        {
          files: ['**/package.json'],
          rules: {
            'island/dependency-checks': ['error', { ignoredDependencies: ['left-pad'] }],
          },
        },
      ]`),
    });
    await buildProjectGraph(workspace.root);

    // Act
    const findings = await lint(workspace.root, ['libs/greet/package.json']);

    // Assert
    assert.deepEqual(findings, []);
  });
});
