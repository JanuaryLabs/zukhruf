import assert from 'node:assert/strict';

import { type NxJsonConfiguration, readJson, updateJson } from '@nx/devkit';

import { test } from '@zukhruf/parameterized-test';

import {
  generatedFile,
  generatorTree,
} from '../../../testing/generator-tree.ts';
import nodeAppGenerator from '../generator.ts';

const stackFiles = [
  '{workspaceRoot}/compose.yml',
  '{workspaceRoot}/.dockerignore',
];

test('the tests of an app of --bundler=esbuild start its service of compose.yml with values of their own, and no process', async () => {
  const tree = generatorTree();

  await nodeAppGenerator(tree, {
    directory: 'services/mail/my-api',
    bundler: 'esbuild',
  });

  const root = 'services/mail/my-api';
  const harness = generatedFile(tree, `${root}/src/testing/stack.ts`);
  for (const line of [
    "const root = join(import.meta.dirname, '../../../../..');",
    "  name: 'acme-my-api',",
    "          'my-api',",
    "          COMPOSE_PROFILES: ['my-api', ...profiles].join(','),",
    "          MY_API_ENV_FILE: join(envFile.path, '.env'),",
    "    url: 'http://my-api:3000',",
  ])
    assert.ok(harness.split('\n').includes(line), `${line}\n${harness}`);
  assert.doesNotMatch(harness, /CONNECTION_STRING|migrated/);
  assert.match(
    generatedFile(tree, `${root}/src/app.test.ts`),
    /\{ name: 'my-api', state: 'exited', exitCode: 1 \}/,
  );
  assert.ok(!tree.exists(`${root}/src/testing/server.ts`));
});

test('each stack of a test names an address that refuses its telemetry, and only the profile telemetry names the collector and waits for telemetry-mcp', async () => {
  const tree = generatorTree();

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  const harness = generatedFile(tree, 'apps/backend/src/testing/stack.ts');
  assert.match(
    harness,
    /^const settings = \{\n {2}DEPLOYMENT_ENVIRONMENT: 'test',\n {2}\/\/ .*\n {2}OTEL_EXPORTER_OTLP_ENDPOINT: 'http:\/\/127\.0\.0\.1:2',\n {2}ALLOWED_ORIGINS: 'http:\/\/localhost',\n\};$/m,
  );
  assert.match(
    harness,
    /^ {4}\.\.\.\(profiles\.includes\('telemetry'\) && \{\n {6}OTEL_EXPORTER_OTLP_ENDPOINT: 'http:\/\/telemetry-collector:4318',\n {4}\}\),$/m,
  );
  assert.match(
    harness,
    /^ {8}start: \[\n {10}'backend',\n {10}\/\/ .*\n {10}\.\.\.\(profiles\.includes\('telemetry'\) \? \['telemetry-mcp'\] : \[\]\),\n {8}\],$/m,
  );
  // A test that gives the variable itself does not compile.
  assert.match(harness, /^ {6}OTEL_EXPORTER_OTLP_ENDPOINT\?: never;$/m);
});

test('in a workspace with the option bun of the test area, the files of the stack are an input of test-bun', async () => {
  const tree = generatorTree();
  updateJson(tree, 'nx.json', (own: NxJsonConfiguration) => ({
    ...own,

    plugins: [{ plugin: '@zukhruf/nx/test', options: { bun: true } }],
  }));

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  const { targetDefaults } = readJson<{
    targetDefaults: Record<string, { inputs?: string[] }>;
  }>(tree, 'nx.json');
  assert.deepEqual(targetDefaults['test-bun']?.inputs, ['...', ...stackFiles]);
});
