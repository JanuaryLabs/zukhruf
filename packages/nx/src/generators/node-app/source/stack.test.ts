import assert from 'node:assert/strict';

import { type NxJsonConfiguration, readJson, updateJson } from '@nx/devkit';
import { parse } from 'yaml';

import { test } from '@zukhruf/parameterized-test';

import {
  generatedFile,
  generatorTree,
} from '../../../testing/generator-tree.ts';
import { asRecord } from '../../compose.ts';
import nodeAppGenerator from '../generator.ts';

const stackFiles = [
  '{workspaceRoot}/compose.yml',
  '{workspaceRoot}/.dockerignore',
];

void test.each(['esbuild', 'none'] as const, (bundler) =>
  test(`the tests of an app of --bundler=${bundler} start its service of compose.yml with values of their own, and no process`, async () => {
    const tree = generatorTree();

    await nodeAppGenerator(tree, {
      directory: 'services/mail/my-api',
      bundler,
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
  }),
);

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

test('Docker checks the health of an app at once, and a test reaches the telemetry MCP server by the name of its service', async () => {
  const tree = generatorTree();

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  const compose: unknown = parse(generatedFile(tree, 'compose.yml'));
  assert.partialDeepStrictEqual(asRecord(compose)?.['services'], {
    backend: {
      healthcheck: { start_period: '60s', start_interval: '250ms' },
    },
    'telemetry-mcp': {
      environment: {
        CLICKHOUSE_MCP_ALLOWED_HOSTS: '127.0.0.1:*,localhost:*,telemetry-mcp:*',
      },
    },
  });
});

test('the logs of the stacks stay out of Git, and with the tests of each app out of the build context', async () => {
  const tree = generatorTree();

  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  await nodeAppGenerator(tree, { directory: 'apps/worker' });
  const ignored = () =>
    ['.gitignore', '.dockerignore'].map((path) => generatedFile(tree, path));
  const written = ignored();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  assert.match(
    generatedFile(tree, '.gitignore'),
    /^coverage\/\ntest-output\/$/m,
  );
  assert.match(
    generatedFile(tree, '.dockerignore'),
    /^\*\*\/test-output\n\*\*\/\*\.test\.ts\napps\/backend\/src\/testing\napps\/worker\/src\/testing$/m,
  );
  assert.match(
    generatedFile(tree, '.dockerignore'),
    /^# No image step reads it, and an edit of it would build the image again\.\ncompose\.yml$/m,
  );
  assert.deepEqual(ignored(), written);
});

void test.each(
  [
    {
      what: 'the option bun of the test area',
      nxJson: {
        plugins: [{ plugin: '@zukhruf/nx/test', options: { bun: true } }],
      },
      expected: ['...', ...stackFiles],
    },
    {
      what: 'a default for test-bun',
      nxJson: { targetDefaults: { 'test-bun': { inputs: ['default'] } } },
      expected: ['default', ...stackFiles],
    },
    { what: 'neither', nxJson: {}, expected: undefined },
  ],
  ({ what, nxJson, expected }) =>
    test(`in a workspace with ${what}, the files of the stack are ${expected === undefined ? 'no' : 'an'} input of test-bun`, async () => {
      const tree = generatorTree();
      updateJson(tree, 'nx.json', (own: NxJsonConfiguration) => ({
        ...own,
        ...nxJson,
      }));

      await nodeAppGenerator(tree, { directory: 'apps/backend' });

      const { targetDefaults } = readJson<{
        targetDefaults: Record<string, { inputs?: string[] }>;
      }>(tree, 'nx.json');
      assert.deepEqual(targetDefaults['test-bun']?.inputs, expected);
    }),
);
