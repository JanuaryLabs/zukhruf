import assert from 'node:assert/strict';
import { test } from 'node:test';

import { type Tree, updateJson } from '@nx/devkit';

import nodeAppGenerator from '../../generators/node-app/generator.ts';
import { zukhrufVersion } from '../../generators/versions.ts';
import { readManifest } from '../../testing/generated-json.ts';
import {
  fileContents,
  generatedFile,
  generatorTree,
} from '../../testing/generator-tree.ts';
import { replaceIn } from '../../testing/replace-in.ts';
import { restoreRemoteSink } from '../../testing/restore-remote-sink.ts';
import sendLogsThroughOpenTelemetry from './send-logs-through-opentelemetry.ts';

const root = 'apps/backend';
const loggingPath = `${root}/src/logging.ts`;
const manifestPath = `${root}/package.json`;
const packages =
  '@opentelemetry/exporter-logs-otlp-http 0.303.0, @opentelemetry/resources 3.2.0, @opentelemetry/sdk-logs 3.2.0';
const step = `send-logs-through-opentelemetry: ${manifestPath} gets`;
const install =
  'which src/logging.ts imports. Run npm install: nx migrate reinstalls only when the dependencies of the root package.json change';

test('a backend that node-app wrote, with a path that a person excluded, sends its logs as a fresh one, and a second run changes nothing', async () => {
  const add = (tree: Tree) => {
    replaceIn(tree, 'src/logging.ts', [
      ["['/api/healthz', '/assets/**']", "['/api/healthz', '/api/metrics']"],
    ]);
  };
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: root });
  add(tree);
  const fresh = generatedFile(tree, loggingPath);
  const { dependencies } = readManifest(tree, manifestPath);
  restoreRemoteSink(tree);
  add(tree);

  const { nextSteps } = await sendLogsThroughOpenTelemetry(tree);
  const moved = fileContents(tree);
  const second = await sendLogsThroughOpenTelemetry(tree);

  assert.equal(generatedFile(tree, loggingPath), fresh);
  assert.deepEqual(readManifest(tree, manifestPath).dependencies, dependencies);
  assert.deepEqual(nextSteps, [`${step} ${packages}, ${install}`]);
  assert.deepEqual(fileContents(tree), moved);
  assert.deepEqual(second.nextSteps, []);
});

test('a @zukhruf/evlog from before sendEventsToOpenTelemetry moves to its pin', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: root });
  restoreRemoteSink(tree);
  updateJson(
    tree,
    manifestPath,
    (manifest: { dependencies: Record<string, string> }) => ({
      ...manifest,
      dependencies: { ...manifest.dependencies, '@zukhruf/evlog': '0.0.1' },
    }),
  );

  const { nextSteps } = await sendLogsThroughOpenTelemetry(tree);

  const { dependencies } = readManifest(tree, manifestPath);
  assert.equal(dependencies['@zukhruf/evlog'], zukhrufVersion);
  assert.deepEqual(nextSteps, [
    `${step} ${packages}, @zukhruf/evlog ${zukhrufVersion}, ${install}`,
  ]);
});

test('a logging.ts with a second sink of a person stays with its package.json, and gets a next step', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: root });
  restoreRemoteSink(tree);
  replaceIn(tree, 'src/logging.ts', [
    ['otlp.plugin()]', 'otlp.plugin(), sentry.plugin()]'],
  ]);
  const own = fileContents(tree);

  const { nextSteps } = await sendLogsThroughOpenTelemetry(tree);

  assert.deepEqual(fileContents(tree), own);
  assert.deepEqual(nextSteps, [
    `send-logs-through-opentelemetry: ${loggingPath} is not as node-app wrote it, so it stays. By hand: add ${packages} to the dependencies of ${root}, raise @zukhruf/evlog to ${zukhrufVersion}, and in place of the RemoteSink over createOTLPDrain give the plugins sendEventsToOpenTelemetry() of @zukhruf/evlog/opentelemetry with a logger of a LoggerProvider of its own, never the one of startNodeSdk(). The README of @zukhruf/evlog shows it`,
  ]);
});
