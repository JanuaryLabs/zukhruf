import assert from 'node:assert/strict';
import { test } from 'node:test';

import { fixtureWorkspace } from '../testing/fixture-workspace.ts';
import { typescriptRuleTester } from '../testing/rule-tester.ts';
import plugin from './plugin.ts';

const tsconfigLib = JSON.stringify({
  compilerOptions: { rootDir: 'src', outDir: 'dist' },
  include: ['src/**/*.ts'],
});

const code = `export const path = process.env.PATH; console.log(path);`;
const errors = { messageId: 'matched' } as const;

test('island/no-process-env and island/no-console are silent in the files an island registers with Nx as generators, executors and migrations, and report its other files', async () => {
  // Arrange: an island whose manifests name the build output, as a published Nx plugin does.
  await using workspace = await fixtureWorkspace({
    'nx.json': '{}',
    'packages/plugin/project.json': JSON.stringify({ tags: ['layer:island'] }),
    'packages/plugin/package.json': JSON.stringify({
      name: '@acme/plugin',
      generators: './generators.json',
      executors: './executors.json',
      'nx-migrations': { migrations: './migrations.json' },
    }),
    'packages/plugin/generators.json': JSON.stringify({
      generators: {
        app: { implementation: './dist/generators/app/generator.js' },
      },
    }),
    'packages/plugin/executors.json': JSON.stringify({
      executors: {
        serve: { implementation: './dist/executors/serve/executor' },
      },
    }),
    'packages/plugin/migrations.json': JSON.stringify({
      generators: {
        'update-1': {
          version: '1.0.0',
          factory: './dist/migrations/update-1#update',
        },
      },
    }),
    'packages/plugin/tsconfig.lib.json': tsconfigLib,
    'packages/plugin/src/generators/app/generator.ts': code,
    'packages/plugin/src/generators/app/files.ts': code,
    'packages/plugin/src/executors/serve/executor.ts': code,
    'packages/plugin/src/migrations/update-1.ts': code,
    'packages/plugin/src/index.ts': code,
  });
  const programFiles = [
    'packages/plugin/src/generators/app/generator.ts',
    'packages/plugin/src/executors/serve/executor.ts',
    'packages/plugin/src/migrations/update-1.ts',
  ].map((file) => ({ code, filename: workspace.path(file) }));
  const libraryFiles = [
    'packages/plugin/src/index.ts',
    'packages/plugin/src/generators/app/files.ts',
  ].map((file) => workspace.path(file));

  // Act and Assert
  typescriptRuleTester().run('no-process-env', plugin.rules['no-process-env'], {
    valid: programFiles,
    invalid: libraryFiles.map((filename) => ({
      code,
      filename,
      errors: [errors],
    })),
  });
  typescriptRuleTester().run('no-console', plugin.rules['no-console'], {
    valid: programFiles,
    invalid: libraryFiles.map((filename) => ({
      code,
      filename,
      errors: [{ messageId: 'console' }],
    })),
  });
});

test('island/no-process-env lints an island whose package.json names a folder as its migrations, and stays silent in the generator it registers', async () => {
  // Arrange: a database package that keeps its SQL files in the folder its manifest names.
  await using workspace = await fixtureWorkspace({
    'nx.json': '{}',
    'packages/db/project.json': JSON.stringify({ tags: ['layer:island'] }),
    'packages/db/package.json': JSON.stringify({
      name: '@acme/db',
      generators: './generators.json',
      migrations: './migrations',
    }),
    'packages/db/generators.json': JSON.stringify({
      generators: {
        app: { implementation: './dist/generators/app/generator.js' },
      },
    }),
    'packages/db/migrations/0001.sql': 'SELECT 1;',
    'packages/db/tsconfig.lib.json': tsconfigLib,
    'packages/db/src/generators/app/generator.ts': code,
    'packages/db/src/index.ts': code,
  });

  // Act and Assert
  typescriptRuleTester().run('no-process-env', plugin.rules['no-process-env'], {
    valid: [
      {
        code,
        filename: workspace.path('packages/db/src/generators/app/generator.ts'),
      },
    ],
    invalid: [
      {
        code,
        filename: workspace.path('packages/db/src/index.ts'),
        errors: [errors],
      },
    ],
  });
});

test('island/no-process-env fails with a SyntaxError when the generators file that a package.json names is malformed JSON', async () => {
  // Arrange
  await using workspace = await fixtureWorkspace({
    'nx.json': '{}',
    'packages/plugin/project.json': JSON.stringify({ tags: ['layer:island'] }),
    'packages/plugin/package.json': JSON.stringify({
      name: '@acme/plugin',
      generators: './generators.json',
    }),
    'packages/plugin/generators.json': '{',
    'packages/plugin/src/index.ts': code,
  });

  // Act and Assert
  assert.throws(
    () =>
      typescriptRuleTester().run(
        'no-process-env',
        plugin.rules['no-process-env'],
        {
          valid: [],
          invalid: [
            {
              code,
              filename: workspace.path('packages/plugin/src/index.ts'),
              errors: [errors],
            },
          ],
        },
      ),
    { name: 'SyntaxError', message: /Expected property name or '\}' in JSON/ },
  );
});

test('island/no-process-env reports a generator-shaped file of an island that registers nothing with Nx', async () => {
  // Arrange: the same layout with no generators, executors or migrations manifest.
  await using workspace = await fixtureWorkspace({
    'nx.json': '{}',
    'packages/plain/project.json': JSON.stringify({ tags: ['layer:island'] }),
    'packages/plain/package.json': JSON.stringify({ name: '@acme/plain' }),
    'packages/plain/tsconfig.lib.json': tsconfigLib,
    'packages/plain/src/generators/app/generator.ts': code,
  });

  // Act and Assert
  typescriptRuleTester().run('no-process-env', plugin.rules['no-process-env'], {
    valid: [],
    invalid: [
      {
        code,
        filename: workspace.path(
          'packages/plain/src/generators/app/generator.ts',
        ),
        errors: [errors],
      },
    ],
  });
});
