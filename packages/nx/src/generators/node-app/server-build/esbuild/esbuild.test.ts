import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  readManifest,
  readNxJson,
} from '../../../../testing/generated-json.ts';
import { generatorTree } from '../../../../testing/generator-tree.ts';
import nodeAppGenerator from '../../generator.ts';

test('the build is an ESM esbuild bundle with each npm package external, whose three entries share their modules', async () => {
  const tree = generatorTree();

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  const { targets } = readManifest(tree, 'apps/backend/package.json').nx;
  assert.equal(targets.build.executor, '@nx/esbuild:esbuild');
  assert.deepEqual(targets.build.options, {
    platform: 'node',
    target: 'esnext',
    bundle: true,
    format: ['esm'],
    main: 'apps/backend/src/server.ts',
    additionalEntryPoints: [
      'apps/backend/src/env.ts',
      'apps/backend/src/instrumentation.ts',
    ],
    tsConfig: 'apps/backend/tsconfig.app.json',
    outputPath: 'apps/backend/dist',
    assets: [],
    declaration: false,
    sourcemap: true,
    esbuildOptions: {
      banner: {
        js: "import { createRequire as nodeCreateRequire } from 'node:module'; const require = nodeCreateRequire(import.meta.url);",
      },
      splitting: true,
    },
  });
  assert.equal(targets.build.configurations.development.skipTypeCheck, true);
  assert.deepEqual(targets.serve, {
    dependsOn: ['^build'],
    options: {
      env: {
        NODE_ENV: 'production',
        NODE_NO_WARNINGS: '1',
        OTEL_LOG_LEVEL: 'warn',
      },
    },
  });
  assert.equal(targets['prune-lockfile'], undefined);
  assert.equal(targets['copy-workspace-modules'], undefined);
  assert.equal(targets.prune, undefined);
  // The format, lint and test areas infer these.
  assert.equal(targets.format, undefined);
  assert.equal(targets.test, undefined);
  assert.ok(!tree.exists('apps/backend/project.json'));
});

test('nx.json gets the esbuild default with the generated-source rule of init', async () => {
  const tree = generatorTree();

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  const { targetDefaults, namedInputs, generators } = readNxJson(tree);
  assert.deepEqual(targetDefaults['@nx/esbuild:esbuild'], {
    cache: true,
    dependsOn: ['^build', 'generate', '^sdk', '...'],
    inputs: [
      'production',
      '^production',
      {
        json: '{workspaceRoot}/tsconfig.json',
        fields: ['extends', 'files', 'include'],
      },
      { dependentTasksOutputFiles: '**/*', transitive: true },
      '...',
      { dependentTasksOutputFiles: '**/*.ts' },
    ],
  });
  assert.deepEqual(targetDefaults.test.dependsOn, ['generate', '^sdk', '...']);
  assert.ok(
    namedInputs.production.includes(
      '!{projectRoot}/sdk-it.config.{js,ts,mjs,mts}',
    ),
  );
  assert.equal(generators['@nx/node'].application.bundler, 'esbuild');
  assert.equal(generators['@nx/node'].application.unitTestRunner, 'none');
});
