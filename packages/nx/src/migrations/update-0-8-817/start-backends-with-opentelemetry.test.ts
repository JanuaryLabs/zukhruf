import assert from 'node:assert/strict';
import { test } from 'node:test';

import { type Tree, readJson, updateJson } from '@nx/devkit';

import nodeAppGenerator from '../../generators/node-app/generator.ts';
import { appPackageVersions } from '../../generators/versions.ts';
import {
  changes,
  generatedFile,
  generatorTree,
} from '../../testing/generator-tree.ts';
import {
  type BackendManifest as Manifest,
  removeOpentelemetry,
} from '../../testing/remove-opentelemetry.ts';
import { replaceIn } from '../../testing/replace-in.ts';
import { restoreProcessHarness } from '../../testing/restore-process-harness.ts';
import openOpentelemetryApiRange from './open-opentelemetry-api-range.ts';
import startBackendsWithOpentelemetry from './start-backends-with-opentelemetry.ts';

const name = 'start-backends-with-opentelemetry';
const root = 'apps/backend';
const api = '@opentelemetry/api';
const adr =
  'https://github.com/JanuaryLabs/zukhruf/blob/main/packages/nx/docs/adr/0042-node-app-writes-an-opentelemetry-start-and-node-loads-env-and-instrumentation-before-the-server.md';
const movedStep = `${name}: ${root} starts OpenTelemetry when OTEL_EXPORTER_OTLP_ENDPOINT is set. Run npm install: nx migrate reinstalls only when the dependencies of the root package.json change`;
const staysStep = `${name}: ${root} stays as it is, because each part needs the others. By hand: write ${root}/src/instrumentation.ts, add @hono/otel, @opentelemetry/api, @opentelemetry/sdk-node, @opentelemetry/semantic-conventions, and start the server with node --import ./src/env.ts --import ./src/instrumentation.ts src/server.ts in the first line of src/server.ts, the CMD of the Dockerfile and src/testing/server.ts, as a new node-app has them: ${adr}`;

const today = async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: root });
  // test-backends-in-stack then replaces it.
  restoreProcessHarness(tree);
  return tree;
};

/** The workspace of `today` as node-app 0.8.815 and the same generators wrote it. */
async function before(): Promise<Tree> {
  const tree = await today();
  removeOpentelemetry(tree);
  replaceIn(tree, 'src/testing/server.ts', [
    [
      `      nodeOptions: [
        '--import',
        './src/env.ts',
        '--import',
        './src/instrumentation.ts',
      ],
`,
      '',
    ],
  ]);
  const startup = `${root}/src/startup.ts`;
  tree.write(startup, `import './env.ts';\n\n${generatedFile(tree, startup)}`);
  return tree;
}

test('a backend with its own instrumentation.ts stays, and one next step names the file', async () => {
  const tree = await before();
  tree.write(`${root}/src/instrumentation.ts`, 'export {};\n');
  const untouched = changes(tree);

  const { nextSteps } = await startBackendsWithOpentelemetry(tree);

  assert.deepEqual(changes(tree), untouched);
  assert.deepEqual(nextSteps, [
    `${name}: ${root}/src/instrumentation.ts is your own, so ${root} stays as it is. node-app writes this file now: compare the two, and the start command, with ${adr}`,
  ]);
});

test('a backend whose src/server.ts flushes with a limit of its own stays as a whole, and the next steps name the file and what it needs', async () => {
  const file = 'src/server.ts';
  const make = (tree: Tree) => {
    replaceIn(tree, 'src/server.ts', [
      ['    await flushLogs();\n', '    await flushLogs(5);\n'],
    ]);
  };
  const step =
    'lost the lines node-app wrote. It needs the first line #!/usr/bin/env -S node --import ./src/env.ts --import ./src/instrumentation.ts, and await shutdownTelemetry() of src/instrumentation.ts after await flushLogs() in onSignal';
  const tree = await before();
  make(tree);
  const untouched = changes(tree);

  const { nextSteps } = await startBackendsWithOpentelemetry(tree);

  assert.deepEqual(changes(tree), untouched);
  assert.deepEqual(nextSteps, [`${name}: ${root}/${file} ${step}`, staysStep]);
});

test('a test harness that a person changed holds nothing back, and a next step names it', async () => {
  const tree = await before();
  replaceIn(tree, 'src/testing/server.ts', [
    ["join(import.meta.dirname, '../..')", 'process.cwd()'],
  ]);
  const harness = generatedFile(tree, `${root}/src/testing/server.ts`);

  const { nextSteps } = await startBackendsWithOpentelemetry(tree);

  assert.ok(tree.exists(`${root}/src/instrumentation.ts`));
  assert.equal(generatedFile(tree, `${root}/src/testing/server.ts`), harness);
  assert.deepEqual(nextSteps, [
    movedStep,
    `${name}: ${root}/src/testing/server.ts lost the lines node-app wrote. Start the server of the tests with node --import ./src/env.ts --import ./src/instrumentation.ts: without them, no test checks its environment`,
  ]);
});

test('a backend that pins @opentelemetry/api 1.9.1 stays on 1.9.1, as a range that also takes the 1.10 of the SDK', async () => {
  const tree = await before();
  updateJson(tree, `${root}/package.json`, (manifest: Manifest) => {
    manifest.dependencies[api] = '1.9.1';
    return manifest;
  });

  await openOpentelemetryApiRange(tree);
  await startBackendsWithOpentelemetry(tree);

  const { dependencies } = readJson<Manifest>(tree, `${root}/package.json`);
  assert.equal(dependencies[api], '^1.9.1');
  assert.equal(
    dependencies['@opentelemetry/sdk-node'],
    appPackageVersions['@opentelemetry/sdk-node'],
  );
});
